# Playwright image with WebKit + all its system libraries (version must match package.json)
FROM mcr.microsoft.com/playwright:v1.49.1-jammy
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
ENV NODE_ENV=production
EXPOSE 10000
CMD ["node", "server.js"]
