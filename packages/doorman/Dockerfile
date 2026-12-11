# A tool's front door, on clouds whose runtime can't itself refuse callers that aren't Kuriko (see
# src/doorman.ts). Also Kuriko's placeholder before a tool is published. No dependencies, no build step.
# Build from the repo root: docker build -f packages/doorman/Dockerfile .
FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9
ENV NODE_ENV=production
WORKDIR /app
COPY packages/doorman/src/doorman.ts packages/doorman/src/main.ts ./
COPY LICENSE NOTICE ./
USER node
EXPOSE 8080
CMD ["node", "main.ts"]
