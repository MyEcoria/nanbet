import { DataTypes, Model, type Sequelize } from 'sequelize';
import type {
  DecimalValue,
  DepositAttributes,
  DepositCreationAttributes,
} from '../types/models.types';

export class Deposit extends Model<DepositAttributes, DepositCreationAttributes> {
  declare id: string;
  declare userId: string;
  declare ticker: string;
  declare txHash: string;
  declare amountRaw: string;
  declare amountMega: DecimalValue;
  declare status: 'credited' | 'swept';
  declare sweepTxHash: string | null;
  declare createdAt: Date;
  declare sweptAt: Date | null;
}

export const initDepositModel = (sequelize: Sequelize): typeof Deposit => {
  Deposit.init(
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
        allowNull: false,
      },
      userId: {
        type: DataTypes.UUID,
        allowNull: false,
        references: {
          model: 'users',
          key: 'id',
        },
        comment: 'User who received this deposit',
      },
      ticker: {
        type: DataTypes.STRING(10),
        allowNull: false,
        comment: 'Currency ticker (XNO, BAN, etc.)',
      },
      txHash: {
        type: DataTypes.STRING(64),
        allowNull: false,
        comment: 'On-chain receive block hash (idempotency key)',
      },
      amountRaw: {
        type: DataTypes.STRING(64),
        allowNull: false,
        comment: 'Deposit amount in raw units',
      },
      amountMega: {
        type: DataTypes.DECIMAL(30, 10),
        allowNull: false,
        comment: 'Deposit amount in display/mega units',
      },
      status: {
        type: DataTypes.ENUM('credited', 'swept'),
        allowNull: false,
        defaultValue: 'credited',
        comment: 'Whether the deposit has been credited and swept to hot wallet',
      },
      sweepTxHash: {
        type: DataTypes.STRING(64),
        allowNull: true,
        defaultValue: null,
        comment: 'Hot wallet sweep transaction hash',
      },
      createdAt: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      sweptAt: {
        type: DataTypes.DATE,
        allowNull: true,
        defaultValue: null,
      },
    },
    {
      sequelize,
      tableName: 'deposits',
      timestamps: false,
      indexes: [
        {
          name: 'deposits_ticker_tx_hash_unique',
          fields: ['ticker', 'txHash'],
          unique: true,
        },
        {
          fields: ['userId'],
        },
        {
          fields: ['status'],
        },
      ],
    }
  );

  return Deposit;
};
