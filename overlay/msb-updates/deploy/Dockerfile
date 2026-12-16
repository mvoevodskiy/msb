FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssh-client ca-certificates python3 curl \
  && rm -rf /var/lib/apt/lists/*

# CLI агентов для входа на сервере (docs/agent-login-on-server.md).
# cursor-agent: официальный установщик, версия закреплена на 2026.12.14-b001b4d (установщик
# параметра версии не принимает и всегда ставит последнюю, поэтому версия подменяется в скрипте).
# Ставим в /opt/cursor-agent (HOME=/root закрыт для непривилегированного пользователя контейнера)
# и делаем ссылки в /usr/local/bin, доступные на чтение и запуск всем.
ARG CURSOR_AGENT_VERSION=2026.12.14-b001b4d
RUN curl -fsSL https://cursor.com/install -o /tmp/cursor-install.sh \
  && sed -i -E "s#[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9a-f]+#${CURSOR_AGENT_VERSION}#g" /tmp/cursor-install.sh \
  && grep -q "lab/${CURSOR_AGENT_VERSION}/" /tmp/cursor-install.sh \
  && HOME=/opt/cursor-agent bash /tmp/cursor-install.sh \
  && rm -f /tmp/cursor-install.sh \
  && ln -sf /opt/cursor-agent/.local/bin/cursor-agent /usr/local/bin/cursor-agent \
  && ln -sf /opt/cursor-agent/.local/bin/agent /usr/local/bin/agent \
  && chmod -R a+rX /opt/cursor-agent

ARG CODEX_VERSION=0.114.0
RUN npm install -g "@openai/codex@${CODEX_VERSION}" && npm cache clean --force
COPY deploy/certs/ /usr/local/share/ca-certificates/msb/
RUN cp /usr/local/share/ca-certificates/msb/Russian_Trusted_Root_CA.crt /etc/ssl/certs/Russian_Trusted_Root_CA.pem \
  && cp /usr/local/share/ca-certificates/msb/Russian_Trusted_Sub_CA.crt /etc/ssl/certs/Russian_Trusted_Sub_CA.pem \
  && cp /usr/local/share/ca-certificates/msb/Russian_Trusted_Sub_CA_2024.crt /etc/ssl/certs/Russian_Trusted_Sub_CA_2024.pem

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .

ENV PORT=8787
ENV MSB_UPDATES_DATA=/data
ENV BOT_MODE=webhook
EXPOSE 8787

VOLUME ["/data"]
CMD ["node", "bin/serve.mjs"]
