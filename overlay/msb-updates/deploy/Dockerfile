FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssh-client ca-certificates python3 \
  && rm -rf /var/lib/apt/lists/*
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
