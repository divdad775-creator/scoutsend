FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN corepack enable && corepack prepare pnpm@8.15.9 --activate && pnpm install --frozen-lockfile

COPY . .
RUN npx prisma generate

# Railway passes service variables into Docker builds only when declared as ARG.
# Next.js imports API route modules at build time and app/api/src/lib/prisma.ts
# requires DATABASE_URL to be set. The placeholder default is used only if Railway
# does not supply a value; the build does not connect to the database.
ARG DATABASE_URL=postgresql://build:build@localhost:5432/build
RUN pnpm build:all

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

RUN apk add --no-cache tini

COPY --from=builder /app/package.json ./
COPY --from=builder /app/pnpm-lock.yaml ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/dist ./dist

EXPOSE 3000 8080

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
