import 'dotenv/config';

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/marble_race',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  numLanes: Number(process.env.NUM_LANES ?? 8),
  houseEdge: Number(process.env.HOUSE_EDGE ?? 0.067),
  minDecimalOdds: Number(process.env.MIN_DECIMAL_ODDS ?? 1.05),
  maxDecimalOdds: Number(process.env.MAX_DECIMAL_ODDS ?? 1000),
};
