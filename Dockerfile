FROM node:20-alpine
WORKDIR /app

# Install deps first for better layer caching
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

# Copy app source
COPY src ./src
COPY public ./public

# Cache dir lives inside the container; on Render/Railway you'd mount a
# persistent volume here if you want cache to survive restarts. Without a
# volume, the cache is simply rebuilt on the next request.
RUN mkdir -p cache

# Render/Railway/Fly all set $PORT. We default to 7050 for local Docker runs.
ENV PORT=7050
EXPOSE 7050

# Don't bake API keys into the image — users provide their own via /configure
# and the keys travel inside the manifest URL.

CMD ["node", "src/server.js"]
