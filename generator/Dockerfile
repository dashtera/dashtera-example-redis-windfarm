FROM node:20-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY index.js windfarm.js ./

CMD ["node", "index.js"]
