FROM node:22-alpine
WORKDIR /app
COPY site/package.json site/package-lock.json ./
RUN npm ci --omit=dev
COPY site/server.mjs ./
COPY site/public ./public
COPY site/legal ./legal
COPY content ./content
ENV CONTENT_DIR=/app/content
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.mjs"]
