# BEACON COMPUTING INITIATIVE
# Developer Seal: CJB-DEV-2026
# Script 58.5 | SHA-256: SHA256SUMS
FROM oven/bun:1
WORKDIR /app
COPY services/duplex-gateway/server.js services/duplex-gateway/SHA256SUMS ./
RUN sha256sum -c SHA256SUMS
USER bun
EXPOSE 10000
CMD ["bun","run","server.js"]
