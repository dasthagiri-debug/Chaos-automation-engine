# Build:  docker build -t ew-simulive-load .
# The image tag MUST match the @playwright/test version in package.json (1.60.0).
FROM mcr.microsoft.com/playwright:v1.60.0-noble
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --ignore-scripts
COPY Pages ./Pages
COPY scripts ./scripts
RUN mkdir -p /app/scripts/load-simulive/results && chown -R pwuser:pwuser /app
USER pwuser
ENV HEADLESS=true
CMD ["node", "scripts/load-simulive/attendee-swarm.js"]
