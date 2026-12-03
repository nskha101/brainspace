# The Linux sandbox a bot gets when its shell is turned on (src/server/bots/sandbox.ts).
# One container per run, thrown away when the run ends, so what a job commonly needs
# is installed here instead of on every run.
FROM node:24-trixie-slim

# The helper @cloudflare/sandbox uses to move files in and out. Its tag must match the
# package version in package.json.
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash ca-certificates curl wget git jq unzip zip ripgrep sqlite3 file less procps iproute2 \
    python3 python3-pip python3-venv poppler-utils \
  && rm -rf /var/lib/apt/lists/*

RUN pip3 install --no-cache-dir --break-system-packages \
    requests pandas openpyxl beautifulsoup4 lxml matplotlib pypdf

RUN mkdir /workspace
WORKDIR /workspace
CMD ["sleep", "infinity"]
