import { DataTypes, Model, type Sequelize } from 'sequelize';
import type { LoginHistoryAttributes, LoginHistoryCreationAttributes } from '../types/models.types';
import type { User } from './User.model';

export class LoginHistory extends Model<LoginHistoryAttributes, LoginHistoryCreationAttributes> {
  declare id: string;
  declare userId: string | null;
  declare ipAddress: string;
  declare createdAt: Date;
  declare validityHours: number;
  declare sessionId: string;
  declare message: string;
  declare isAuthenticated: boolean;
  declare authToken: string | null;
  declare authTokenHash: string | null;
  declare expiresAt: Date;
  declare user?: User;
}

export const initLoginHistoryModel = (sequelize: Sequelize): typeof LoginHistory => {
  LoginHistory.init(
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
        allowNull: false,
      },
      userId: {
        type: DataTypes.UUID,
        allowNull: true,
        references: {
          model: 'users',
          key: 'id',
        },
      },
      ipAddress: {
        type: DataTypes.STRING,
        allowNull: false,
        comment: 'IP address of the user',
      },
      createdAt: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      validityHours: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 24,
        comment: 'Validity duration in hours',
      },
      sessionId: {
        type: DataTypes.UUID,
        allowNull: false,
        unique: true,
        comment: 'Unique session identifier',
      },
      message: {
        type: DataTypes.STRING,
        allowNull: false,
        comment: 'Message to be signed',
      },
      isAuthenticated: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        comment: 'Whether session has been authenticated',
      },
      authToken: {
        type: DataTypes.STRING,
        allowNull: true,
        comment: 'Deprecated legacy column (kept null; SHA-256 hash stored in authTokenHash)',
      },
      authTokenHash: {
        type: DataTypes.STRING(64),
        allowNull: true,
        unique: true,
        comment: 'SHA-256 hash of the opaque authentication token',
      },
      expiresAt: {
        type: DataTypes.DATE,
        allowNull: false,
        comment: 'Session expiration timestamp',
      },
    },
    {
      sequelize,
      tableName: 'login_history',
      timestamps: false,
      indexes: [
        {
          name: 'login_history_auth_token_hash_unique',
          fields: ['authTokenHash'],
          unique: true,
        },
        {
          name: 'login_history_message_idx',
          fields: ['message'],
        },
        {
          name: 'login_history_expires_at_idx',
          fields: ['expiresAt'],
        },
      ],
    }
  );

  return LoginHistory;
};
