FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS builder

WORKDIR /app

COPY ui/package.json ui/package-lock.json ./

# `npm ci` and nothing else: it fails when package.json and the lockfile
# disagree, and a fallback to `npm install` would re-resolve the ranges and
# install versions the lockfile does not name. The COPY above names the lockfile
# without a `*`, so a build with no lockfile stops too.
RUN npm ci

# See .dockerignore: node_modules must stay out of this context, or this line
# merges the build host's installed tree over the one npm ci just resolved,
# and the lockfile has no effect.
COPY ui/ .

# Copy shared theme files (CSS imports reference ../../theme/)
COPY theme/ ../theme/

RUN npm run build
