# SaladCloud A/B test image (2026-12-03): the render half of modal_motion.py's render_image + hf_render_image —
# the same Debian / Python 3.11 base, ffmpeg + fonts + Chrome runtime libs, Node 20 for motion/, Node 22 +
# HyperFrames 0.8.181 for motion-hf/ — without the Python ML stack the HyperFrames render does not use.
# Built by .github/workflows/salad-hf-image.yml from a staged context (motion/, motion-hf/, worker.py). No secrets.
FROM python:3.11-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg curl ca-certificates gnupg xz-utils unzip \
      fonts-noto-core fonts-noto-color-emoji \
      libnss3 libdbus-1-3 libatk1.0-0 libgbm-dev libasound2 libxrandr2 \
      libxkbcommon-dev libxfixes3 libxcomposite1 libxdamage1 libatk-bridge2.0-0 \
      libpango-1.0-0 libcairo2 libcups2 libgl1 libglib2.0-0 \
 && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
 && apt-get install -y nodejs && rm -rf /var/lib/apt/lists/*

ENV NODE22=/opt/node22 HYPERFRAMES_NO_TELEMETRY=1 DO_NOT_TRACK=1 HYPERFRAMES_SKIP_SKILLS=1
RUN curl -fsSL https://nodejs.org/dist/v22.12.0/node-v22.12.0-linux-x64.tar.xz | tar -xJ -C /opt \
 && mv /opt/node-v22.12.0-linux-x64 /opt/node22 && /opt/node22/bin/node --version \
 && PATH=/opt/node22/bin:$PATH npm install -g hyperframes@0.8.181 --no-audit --no-fund \
 && PATH=/opt/node22/bin:$PATH hyperframes browser ensure

COPY motion /app/motion
RUN cd /app/motion && npm ci --no-audit --no-fund && node scripts/sfx.mjs

COPY motion-hf /app/motion-hf
RUN cd /app/motion-hf && PATH=/opt/node22/bin:$PATH PUPPETEER_SKIP_DOWNLOAD=true npm ci --no-audit --no-fund \
 && PATH=/opt/node22/bin:$PATH node build/bundle.mjs && ls -la dist

COPY worker.py /app/worker.py
CMD ["python", "-u", "/app/worker.py"]
