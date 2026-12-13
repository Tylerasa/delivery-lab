FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install
COPY . .
# Each service picks its own command in docker-compose.yml
CMD ["npm", "run", "start:api"]
