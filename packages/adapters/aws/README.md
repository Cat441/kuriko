# @kuriko/adapter-aws

Work in progress (#168). So far it reads secrets, seals people's tokens, builds tools, runs them, and tells the gateway when uploads land and builds finish. It isn't a whole `CloudAdapter` yet: tools' addresses (#267), the Terraform (#268) and the installer (#269) come next.

| Interface | AWS | Notes |
| --- | --- | --- |
| `Secrets` | Secrets Manager, read-only | Kuriko's own secrets are named in the install's own account and region (`ref(name)` gives just the name). A data source's ref is a secret's full ARN: in the install's own account and region, or listed in the install's `data_source_secrets` (exact ARNs, or prefixes ending in `*`), so a team can keep a secret where it already is, in another account or region. Anything else is refused before AWS is called. A version is a version id or a staging label (`AWSPREVIOUS`). |
| `Builder` | CodeBuild (ARM, privileged for `docker build`), with sources and built zips in one versioned S3 bucket | The upload link is a presigned `PUT` signed for `If-None-Match: *`: it creates its object once and can't replace it. Each build runs `docker build` on the tool's Dockerfile, as on every cloud, then packs it for Lambda Web Functions, which run Node from a zip rather than images (see "Builds" below). A zip is named by its SHA-256 and written once; its ref is `s3://<bucket>/artifacts/<tool>/<sha256>.zip@sha256:<sha256>`. Kept sources are copied to `kept/`, outside the lifecycle rule for `sources/`. `forget` deletes every version of a tool's files, since the bucket keeps versions. |
| `Runtime` | Lambda Web Functions: one function per tool, `<prefix>-tool-<id>` | Each deploy is a new revision (which never changes) with its own preview endpoint (`p-<8 hex>`). The tool's own address is a second endpoint, `live`, made by the first promote and pointed at one revision at a time; it never follows new revisions, so a deploy never takes traffic. Promote and rollback move it; the history is a tag on the function. Every endpoint takes IAM-signed requests only (see "Running tools" below). |
| `DeployEvents` | EventBridge rules for the bucket's uploads to `sources/` and the project's finished builds, sent to `/hooks/aws` by an API destination | The destination's connection sends `Authorization: Bearer <key>`; the gateway compares it (as digests, in constant time) with the key in Secrets Manager, before reading the body. See "Deploy events" below. |
| `Keys` | Envelope encryption: AES-256-GCM locally, with a data key from KMS (`GenerateDataKey`) | KMS's own `Encrypt` takes at most 4 KB, which a token set can pass. The context is bound twice: as the data key's KMS encryption context, and as GCM's additional data. Decrypt always names the install's key, so a ciphertext from any other key is refused, and nothing in a ciphertext picks a key or an address. KMS's encrypted data key names its key version, so ciphertexts keep opening after the key rotates. |

The context goes to KMS as encryption context, so **CloudTrail records it with every decrypt**. Kuriko's contexts say whose token and for which connection (`user:<email>/<connector>`), which is useful to a security team auditing token use, and is also people's email addresses in the install's CloudTrail.

## Builds

Web Functions run Node.js from a zip, so a build turns the tool's image into one (`pack.ts`, run in the build in a Node container with no network):

- It finds the image the Dockerfile's final stage starts from (through named stages and `ARG` defaults), and keeps only the files the tool's own layers add on top of it, applying deletions between layers as Docker does. The base image's files (Node itself, the OS) stay behind: the Web Functions runtime has its own.
- The image's command must be `node <script> [args]` (Node's own `docker-entrypoint.sh` is looked through). Anything else fails the build, saying so: tools that aren't Node can't run on AWS yet (#262).
- It adds a launcher (`.kuriko/launch.mjs`) that tells the tool where to listen (tools listen on `PORT`; Web Functions give `AWS_LAMBDA_HTTP_ENDPOINT`), sets the image's own environment and working directory, and runs the script.

**A tool's build gets no identity.** Tool code runs only in `docker build`'s RUN steps. CodeBuild keeps the build's credentials at `169.254.170.2`; checked against real CodeBuild, a RUN step given the path got them. So before the tool's image builds, a firewall rule (`DOCKER-USER`) keeps Docker's containers off link-local addresses: RUN steps then reach neither the credentials nor instance metadata, still reach the internet (for `npm ci`), and Kuriko's own steps keep the build's credentials. The real test checks a RUN step can't reach the address at all.

## Running tools

A tool's zip runs on Node 24 with Kuriko's launcher as its entry point (`AWS_LAMBDA_NODEJS_ENTRYPOINT`). Checked against real Web Functions:

- **Only Kuriko reaches a tool.** Endpoints take IAM-signed requests only; anything else gets 403. The gateway signs each request for its exact method, path and query (`lambda`, SigV4), with the body unsigned (`UNSIGNED-PAYLOAD`) so it can stream, and only for its own tools' endpoint addresses. Lambda takes the signature off before the tool sees the request.
- **A tool's credentials do nothing.** Lambda gives every function its role's credentials, in variables the tool's code can read (deleting them from `process.env`, which the launcher does, leaves them in `/proc/self/environ`). So the tools' role may only write to the tools' log group: no S3, no KMS, nothing else. The contract checks it from inside a running tool, by trying to list buckets and roles with whatever credentials it finds. Instance metadata isn't there, and Lambda's metadata endpoint gives only where the tool runs.
- **Logs** need a log group made beforehand, and its companion `<name>.local`, which Lambda also writes to. The role can write to both and create neither. All of an install's tools share the group and the role, so one tool could write lines into another's log stream; a role per tool would mean the gateway could make IAM roles, which is far worse.
- **Shutting tools off from the internet** is an egress network connector (`egress_connector`) into subnets with no route out, in a VPC with DNS turned off and a security group that allows nothing out. Checked: the tool then reaches no address and no name lookup, and its logs still arrive (Lambda delivers them from outside). Without a connector, tools reach the internet.
- **Limits.** A function holds at most 50 revisions and 10 endpoints. Only the 3 newest previews keep an endpoint, and a tool keeps 40 revisions: older ones are deleted, never the live one or the one rollback goes back to.
- **Lambda reads zips** with its own service principal, so the bucket's policy lets `lambda.amazonaws.com` read `artifacts/`, for this account's tool functions only. The tools' role never reads the bucket. Lambda reads on behalf of a function's *revision* (`web-function/<name>/revision/…`), so the policy's `aws:SourceArn` must end in `*`: naming a function exactly refuses every deploy.

## Deploy events

A deploy moves from upload to build to revision when something tells the gateway to. Without events, that's someone checking (`deploy_status`); with them, AWS tells the gateway itself:

- S3 sends the bucket's events to EventBridge (the bucket's `EventBridgeConfiguration`).
- Two rules on the default event bus pick out uploads under `sources/` in the tools' bucket, and Kuriko's project's builds that finished (succeeded, failed, faulted, stopped or timed out).
- Both go to an API destination: `POST <gateway>/hooks/aws`, with the event as the body. Its connection adds `Authorization: Bearer <key>`, a random key EventBridge keeps (in its own Secrets Manager secret) and the gateway reads from the install's.

The key only keeps strangers from making the gateway look early: an event says which deploy to look at, never what happened, and the gateway reads the upload or build from S3 and CodeBuild itself. A key shorter than 32 characters refuses every event rather than make the check easy to pass. Checked against real AWS: a real upload and build arrive with the key and read as the deploy's own, and the rule leaves the build's own zip upload out.

## Secrets this install can't read

The gateway is granted secrets one by one, never all of them (rule 1). Checked against real AWS, with a role that may read `kuriko-test/*` only:

- a missing secret under its grant answers `ResourceNotFoundException`;
- any secret outside it, whether it exists or not, answers `AccessDeniedException`, so AWS never says whether it exists.

Both read as `NotFoundError`. The message says the secret may exist but not be granted.

## How it calls AWS

Without AWS's SDK, which would add megabytes to the gateway image for a few requests: KMS and Secrets Manager are JSON APIs, called with a signed `POST` to the service's endpoint in the region, with no redirects followed.

- **Signing** (`sigv4.ts`) is AWS Signature Version 4, checked against AWS's own test suite (`sigv4-vectors.json`, from `aws-c-auth`, Apache-2.0) and against real KMS and Secrets Manager.
- **Credentials** come from the environment (as Lambda gives a function its role's), else the container credentials endpoint (as ECS gives a task its role's; a full URI must be HTTPS or on the machine or ECS's address), else the signed-in AWS CLI (`aws configure export-credentials`, which follows `AWS_PROFILE`). They're cached until five minutes before they expire, and never logged.

## Against real AWS

The offline tests run with `npm test`, against a fake KMS and Secrets Manager. The real check (secrets and keys only; the full contract comes with the rest of the adapter) needs a throwaway key and secret, made as an account signed in with the AWS CLI:

```bash
export AWS_PROFILE=<a test account's profile> AWS_REGION=eu-west-2
KEY=$(aws kms create-key --description "Kuriko adapter test (throwaway)" --query KeyMetadata.Arn --output text)
aws secretsmanager create-secret --name kuriko-contract-secret --secret-string contract-secret-value
```

Then `KURIKO_AWS_TEST_KMS_KEY=$KEY npm run test:aws`. It rotates the key once each run (KMS allows a few on-demand rotations per key). Afterwards:

```bash
aws secretsmanager delete-secret --secret-id kuriko-contract-secret --force-delete-without-recovery
aws kms schedule-key-deletion --key-id $KEY --pending-window-in-days 7
```

A KMS key can't be deleted at once: it waits at least 7 days, costing a little until then.

## Against a real bucket and CodeBuild

The builder's real check runs every builder guarantee in the adapter contract, plus AWS's own: the firewall, a pages-only tool packed with its server, and a refused non-Node tool. It needs a throwaway versioned bucket, a CodeBuild project and its role:

```bash
export AWS_PROFILE=<a test account's profile> AWS_REGION=eu-west-2; A=$(aws sts get-caller-identity --query Account --output text)
B=kuriko-test-builds-$(openssl rand -hex 3)
aws s3api create-bucket --bucket $B --create-bucket-configuration LocationConstraint=$AWS_REGION
aws s3api put-bucket-versioning --bucket $B --versioning-configuration Status=Enabled
aws iam create-role --role-name kuriko-test-builds --assume-role-policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"codebuild.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
aws iam put-role-policy --role-name kuriko-test-builds --policy-name builds --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[
  {\"Effect\":\"Allow\",\"Action\":\"s3:GetObject\",\"Resource\":\"arn:aws:s3:::${B}/sources/*\"},
  {\"Effect\":\"Allow\",\"Action\":\"s3:PutObject\",\"Resource\":\"arn:aws:s3:::${B}/artifacts/*\"},
  {\"Effect\":\"Allow\",\"Action\":[\"logs:CreateLogStream\",\"logs:PutLogEvents\"],\"Resource\":\"arn:aws:logs:${AWS_REGION}:${A}:log-group:/kuriko-test/builds:*\"}]}"
aws logs create-log-group --log-group-name /kuriko-test/builds
aws codebuild create-project --name kuriko-test-builds --source 'type=NO_SOURCE,buildspec=version: 0.2' --artifacts type=NO_ARTIFACTS \
  --environment type=ARM_CONTAINER,image=aws/codebuild/amazonlinux-aarch64-standard:3.0,computeType=BUILD_GENERAL1_SMALL,privilegedMode=true \
  --service-role arn:aws:iam::${A}:role/kuriko-test-builds --logs-config "cloudWatchLogs={status=ENABLED,groupName=/kuriko-test/builds}"
```

Then `KURIKO_AWS_TEST_BUILD_BUCKET=$B KURIKO_AWS_TEST_BUILD_PROJECT=kuriko-test-builds npm run test:aws`. Afterwards, delete the project, the log group, the role (its policy first), and the bucket with every version in it.

## Against real Web Functions

The runtime's real check runs the contract's runtime guarantees on real builds: revisions, promote and rollback, a real tool answering only signed requests, and what a running tool can reach, with and without the egress connector. On top of the builder's bucket and project above, it needs Lambda allowed to read the zips, the tools' role and log groups, and (for the no-internet check) a connector into a network with no way out:

```bash
aws s3api put-bucket-policy --bucket $B --policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"lambda.amazonaws.com\"},
  \"Action\":[\"s3:GetObject\",\"s3:GetObjectVersion\"],\"Resource\":\"arn:aws:s3:::${B}/artifacts/*\",
  \"Condition\":{\"StringEquals\":{\"aws:SourceAccount\":\"${A}\"},\"ArnLike\":{\"aws:SourceArn\":\"arn:aws:lambda:${AWS_REGION}:${A}:web-function/kuriko-test-tool-*\"}}}]}"
aws iam create-role --role-name kuriko-test-tools --assume-role-policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
aws logs create-log-group --log-group-name /kuriko-test/tools
aws logs create-log-group --log-group-name /kuriko-test/tools.local
aws iam put-role-policy --role-name kuriko-test-tools --policy-name logs --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",
  \"Action\":[\"logs:CreateLogStream\",\"logs:PutLogEvents\"],\"Resource\":[\"arn:aws:logs:${AWS_REGION}:${A}:log-group:/kuriko-test/tools:*\",\"arn:aws:logs:${AWS_REGION}:${A}:log-group:/kuriko-test/tools.local:*\"]}]}"

# A network with no way out: no internet gateway, no DNS, a security group that allows nothing out.
V=$(aws ec2 create-vpc --cidr-block 10.99.0.0/24 --query Vpc.VpcId --output text)
aws ec2 modify-vpc-attribute --vpc-id $V --enable-dns-support '{"Value":false}'
S1=$(aws ec2 create-subnet --vpc-id $V --cidr-block 10.99.0.0/26 --availability-zone ${AWS_REGION}a --query Subnet.SubnetId --output text)
S2=$(aws ec2 create-subnet --vpc-id $V --cidr-block 10.99.0.64/26 --availability-zone ${AWS_REGION}b --query Subnet.SubnetId --output text)
G=$(aws ec2 create-security-group --vpc-id $V --group-name kuriko-test-tools --description "Tools: nothing out" --query GroupId --output text)
aws ec2 revoke-security-group-egress --group-id $G --ip-permissions '[{"IpProtocol":"-1","IpRanges":[{"CidrIp":"0.0.0.0/0"}]}]'
aws iam create-role --role-name kuriko-test-connector --assume-role-policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
aws iam attach-role-policy --role-name kuriko-test-connector --policy-arn arn:aws:iam::aws:policy/AWSLambdaNetworkConnectorOperatorPolicy
aws lambda-core create-network-connector --name kuriko-test-tools --operator-role arn:aws:iam::${A}:role/kuriko-test-connector \
  --configuration "{\"VpcEgressConfiguration\":{\"SubnetIds\":[\"$S1\",\"$S2\"],\"SecurityGroupIds\":[\"$G\"],\"NetworkProtocol\":\"IPv4\",\"AssociatedComputeResourceTypes\":[\"WebFunction\"]}}"
```

The connector takes a few minutes to become `ACTIVE` (`aws lambda-core get-network-connector`). Then run with `KURIKO_AWS_TEST_TOOL_ROLE=arn:aws:iam::$A:role/kuriko-test-tools KURIKO_AWS_TEST_TOOL_LOGS=/kuriko-test/tools KURIKO_AWS_TEST_EGRESS_CONNECTOR=<its VersionArn>` as well. The tests delete the functions they make. Afterwards, delete the connector, the security group, subnets and VPC (once the connector's network interfaces are gone), both roles, and the log groups.

## Against real EventBridge

The events' real check uploads a source and runs a build, then reads what reached a stand-in for the gateway's `/hooks`: a Web Function with a public endpoint that records what it's sent, and hands it back only to someone with its own key. With the builder's bucket and project from above:

```bash
umask 077; openssl rand -base64 36 | tr '+/' '-_' | tr -d '=\n' > events.key; openssl rand -hex 24 > receiver.key
aws s3api put-bucket-notification-configuration --bucket $B --notification-configuration '{"EventBridgeConfiguration":{}}'
# The receiver: index.js records POST /hooks/aws ({authorization, body}) and returns them on GET /seen with x-receiver-key.
# Zip it (with {"type":"module"} as package.json), put it at $B/receiver/recv.zip, let Lambda read receiver/* (aws:SourceArn
# web-function/kuriko-test-receiver/*), give it a role Lambda can assume (no permissions), and create it with an
# ApplicationManaged endpoint and RECEIVER_KEY=$(cat receiver.key) in its environment.
python3 -c "import json; print(json.dumps({'ApiKeyAuthParameters':{'ApiKeyName':'Authorization','ApiKeyValue':'Bearer '+open('events.key').read()}}))" > auth.json
C=$(aws events create-connection --name kuriko-test-hooks --authorization-type API_KEY --auth-parameters file://auth.json --query ConnectionArn --output text); rm auth.json
D=$(aws events create-api-destination --name kuriko-test-hooks --connection-arn $C --invocation-endpoint https://<receiver>/hooks/aws \
  --http-method POST --invocation-rate-limit-per-second 10 --query ApiDestinationArn --output text)
aws iam create-role --role-name kuriko-test-events --assume-role-policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"events.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
aws iam put-role-policy --role-name kuriko-test-events --policy-name invoke --policy-document \
  "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"events:InvokeApiDestination\",\"Resource\":\"${D%/*}/*\"}]}"
aws events put-rule --name kuriko-test-uploads --event-pattern \
  "{\"source\":[\"aws.s3\"],\"detail-type\":[\"Object Created\"],\"detail\":{\"bucket\":{\"name\":[\"$B\"]},\"object\":{\"key\":[{\"prefix\":\"sources/\"}]}}}"
aws events put-rule --name kuriko-test-builds --event-pattern \
  '{"source":["aws.codebuild"],"detail-type":["CodeBuild Build State Change"],"detail":{"project-name":["kuriko-test-builds"],"build-status":["SUCCEEDED","FAILED","FAULT","STOPPED","TIMED_OUT"]}}'
for r in kuriko-test-uploads kuriko-test-builds; do
  aws events put-targets --rule $r --targets "Id=gateway,Arn=$D,RoleArn=arn:aws:iam::$A:role/kuriko-test-events"
done
```

Then run with `KURIKO_AWS_TEST_ACCOUNT=$A KURIKO_AWS_TEST_EVENTS_RECEIVER=https://<receiver> KURIKO_AWS_TEST_EVENTS_RECEIVER_KEY=$(cat receiver.key) KURIKO_AWS_TEST_EVENTS_KEY=$(cat events.key)` as well as the builder's two. Afterwards, delete the rules' targets and the rules, the destination, the connection, the role, the receiver function and its role.
