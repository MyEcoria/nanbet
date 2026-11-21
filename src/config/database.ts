import { Sequelize } from 'sequelize';
import { CrashBet, initCrashBetModel } from '../models/CrashBet.model';
import { CrashGame, initCrashGameModel } from '../models/CrashGame.model';
import { Deposit, initDepositModel } from '../models/Deposit.model';
import { initLoginHistoryModel, LoginHistory } from '../models/LoginHistory.model';
import { initMaintenanceModel, Maintenance } from '../models/Maintenance.model';
import { initSportsBetModel, SportsBet } from '../models/SportsBet.model';
import { initSportsMatchModel, SportsMatch } from '../models/SportsMatch.model';
import { initUserModel, User } from '../models/User.model';
import { initWithdrawalModel, Withdrawal } from '../models/Withdrawal.model';
import { logger } from '../utils/logger';

function requireDbEnv(name: string, defaultValue?: string): string {
  const value = process.env[name];
  if (value !== undefined && value !== '') {
    return value;
  }
  if (defaultValue !== undefined) {
    return defaultValue;
  }
  if (process.env.NODE_ENV === 'test') {
    return '';
  }
  throw new Error(`Missing required database environment variable: ${name}`);
}

const DB_HOST = requireDbEnv('DB_HOST', 'localhost');
const DB_PORT = Number.parseInt(requireDbEnv('DB_PORT', '3306'), 10);
const DB_NAME = requireDbEnv('DB_NAME', 'nanbet');
const DB_USER = requireDbEnv('DB_USER', 'nanbet');
const DB_PASSWORD = requireDbEnv('DB_PASSWORD');

const sequelize = new Sequelize({
  dialect: 'mysql',
  host: DB_HOST,
  port: DB_PORT,
  database: DB_NAME,
  username: DB_USER,
  password: DB_PASSWORD,
  logging: (msg) => logger.debug(msg),
  pool: {
    max: 10,
    min: 2,
    acquire: 30000,
    idle: 10000,
  },
  define: {
    charset: 'utf8mb4',
    collate: 'utf8mb4_unicode_ci',
  },
});

initUserModel(sequelize);
initDepositModel(sequelize);
initLoginHistoryModel(sequelize);
initCrashGameModel(sequelize);
initCrashBetModel(sequelize);
initWithdrawalModel(sequelize);
initMaintenanceModel(sequelize);
initSportsMatchModel(sequelize);
initSportsBetModel(sequelize);

User.hasMany(Deposit, {
  foreignKey: 'userId',
  as: 'deposits',
});

Deposit.belongsTo(User, {
  foreignKey: 'userId',
  as: 'user',
});

User.hasMany(LoginHistory, {
  foreignKey: 'userId',
  as: 'loginHistory',
});

LoginHistory.belongsTo(User, {
  foreignKey: 'userId',
  as: 'user',
});

CrashGame.hasMany(CrashBet, {
  foreignKey: 'gameId',
  as: 'bets',
});

CrashBet.belongsTo(CrashGame, {
  foreignKey: 'gameId',
  as: 'game',
});

User.hasMany(CrashBet, {
  foreignKey: 'userId',
  as: 'crashBets',
});

CrashBet.belongsTo(User, {
  foreignKey: 'userId',
  as: 'user',
});

User.hasMany(Withdrawal, {
  foreignKey: 'userId',
  as: 'withdrawals',
});

Withdrawal.belongsTo(User, {
  foreignKey: 'userId',
  as: 'user',
});

SportsMatch.hasMany(SportsBet, {
  foreignKey: 'matchId',
  as: 'bets',
});

SportsBet.belongsTo(SportsMatch, {
  foreignKey: 'matchId',
  as: 'match',
});

User.hasMany(SportsBet, {
  foreignKey: 'userId',
  as: 'sportsBets',
});

SportsBet.belongsTo(User, {
  foreignKey: 'userId',
  as: 'user',
});

export {
  sequelize,
  User,
  Deposit,
  LoginHistory,
  CrashGame,
  CrashBet,
  Withdrawal,
  Maintenance,
  SportsMatch,
  SportsBet,
};
