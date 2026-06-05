FROM node:20-alpine
WORKDIR /app

# ffmpeg — powers the FAST embed-subtitle path: ffmpeg reads the MKV SeekHead/Cues
# index and HTTP-Range-fetches ONLY the chosen subtitle stream's bytes (a few
# hundred KB) instead of streaming the whole multi-GB file. WITHOUT this, the
# `ffmpeg-static` npm binary (glibc-linked) silently fails to exec on Alpine/musl,
# so ffmpegBin() handed back a non-runnable path, the fast path returned null, and
# EVERY embed fell back to the slow full-file download (1GB+, 10-min timeouts that
# starved the free-tier event loop). Install the native musl ffmpeg and point the
# code straight at it via FFMPEG_PATH (checked first in ffmpegBin()).
RUN apk add --no-cache ffmpeg
ENV FFMPEG_PATH=/usr/bin/ffmpeg

# Tesseract — local OCR for PGS (Blu-ray image) subtitles. RAM-light (fits the
# 512MB tier where PaddleOCR/surya OOM), Alpine-packaged, no API. Used for the
# rare "PGS-only movie with no external text sub" residual. /api/diag/tesseract
# proves it runs + measures speed on the real free-tier CPU. data-eng = English
# (the realistic PGS case — anime carries text subs, so PGS ≈ English movies).
RUN apk add --no-cache tesseract-ocr tesseract-ocr-data-eng

# Install deps first for better layer caching
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

# Copy app source
COPY src ./src
COPY public ./public
# Bundled native binaries (alass-linux64 → SRT-to-SRT auto-sync). Statically
# linked ELF, so it runs on Alpine/musl. Re-assert the exec bit defensively in
# case the build context didn't preserve it.
COPY bin ./bin
RUN chmod +x bin/* 2>/dev/null || true

# Cache + data dirs live inside the container; on Render/Railway you'd mount
# a persistent volume here if you want cache to survive restarts. Without a
# volume the cache is simply rebuilt on the next request (gtranslate is free
# so re-translation cost is zero).
RUN mkdir -p cache data

# Render/Railway/Fly inject $PORT at runtime. Don't hard-code it here — a
# baked `ENV PORT=...` would shadow the platform's value on some runtimes.
# Local `docker run` without -e PORT defaults to 7050 from server.js.
EXPOSE 7050 10000

# Don't bake API keys into the image — users provide their own via /configure
# and the keys live inside the encrypted token store.

CMD ["node", "src/server.js"]
