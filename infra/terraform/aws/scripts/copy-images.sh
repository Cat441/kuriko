# Starts the image copy (images.tf) and waits for it to finish. Run by Terraform, with its credentials.
set -euo pipefail
id=$(aws codebuild start-build --region "$REGION" --project-name "$PROJECT" \
  --environment-variables-override "$OVERRIDES" --query build.id --output text)
echo "Copying Kuriko's images: build $id"
for _ in $(seq 1 180); do
  status=$(aws codebuild batch-get-builds --region "$REGION" --ids "$id" --query 'builds[0].buildStatus' --output text)
  case "$status" in
    SUCCEEDED) echo "Copied."; exit 0 ;;
    IN_PROGRESS) sleep 10 ;;
    *) echo "The copy ended $status. Its log is in CloudWatch, $LOG_GROUP (build $id)." >&2; exit 1 ;;
  esac
done
echo "The copy took more than 30 minutes (build $id)." >&2
exit 1
