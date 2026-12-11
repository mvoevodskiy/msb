FROM node:22-alpine
WORKDIR /app
COPY site/package.json site/package-lock.json site/
COPY landing/site/package.json landing/site/package-lock.json landing/site/
RUN npm ci --omit=dev --prefix site && npm ci --omit=dev --prefix landing/site
COPY site/server.mjs site/flow.mjs site/
COPY site/public site/public
COPY site/legal site/legal
COPY content content
COPY landing/content landing/content
COPY landing/site/render.mjs landing/site/render.mjs
COPY landing/site/public landing/site/public
COPY aide-voice/widget.html aide-voice/widget.css aide-voice/widget.js aide-voice/voice-session.js aide-voice/
COPY aide-voice/assets/avatar.webp aide-voice/assets/avatar.webp
ENV CONTENT_DIR=/app/content
ENV PORT=8080
EXPOSE 8080
WORKDIR /app/site
CMD ["node", "server.mjs"]
