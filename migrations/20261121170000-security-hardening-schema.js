'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    // 1. Create `deposits` table for idempotent deposit tracking (CRIT-01)
    const tables = await queryInterface.showAllTables();
    if (!tables.includes('deposits')) {
      await queryInterface.createTable('deposits', {
        id: {
          type: Sequelize.UUID,
          defaultValue: Sequelize.UUIDV4,
          primaryKey: true,
          allowNull: false,
        },
        userId: {
          type: Sequelize.UUID,
          allowNull: false,
          references: {
            model: 'users',
            key: 'id',
          },
        },
        ticker: {
          type: Sequelize.STRING(10),
          allowNull: false,
        },
        txHash: {
          type: Sequelize.STRING(64),
          allowNull: false,
        },
        amountRaw: {
          type: Sequelize.STRING(64),
          allowNull: false,
        },
        amountMega: {
          type: Sequelize.DECIMAL(30, 10),
          allowNull: false,
        },
        status: {
          type: Sequelize.ENUM('credited', 'swept'),
          allowNull: false,
          defaultValue: 'credited',
        },
        sweepTxHash: {
          type: Sequelize.STRING(64),
          allowNull: true,
          defaultValue: null,
        },
        createdAt: {
          type: Sequelize.DATE,
          allowNull: false,
          defaultValue: Sequelize.NOW,
        },
        sweptAt: {
          type: Sequelize.DATE,
          allowNull: true,
          defaultValue: null,
        },
      });

      await queryInterface.addIndex('deposits', ['ticker', 'txHash'], {
        name: 'deposits_ticker_tx_hash_unique',
        unique: true,
      });
      await queryInterface.addIndex('deposits', ['userId'], { name: 'deposits_user_id_idx' });
      await queryInterface.addIndex('deposits', ['status'], { name: 'deposits_status_idx' });
    }

    // 2. Hash auth tokens & add missing indexes on `login_history` (CRIT-02, MED-03)
    const loginTable = await queryInterface.describeTable('login_history');
    if (!loginTable.authTokenHash) {
      await queryInterface.addColumn('login_history', 'authTokenHash', {
        type: Sequelize.STRING(64),
        allowNull: true,
        unique: true,
      });

      // Migrate any active plaintext tokens to SHA-256 hashes and scrub plaintext column
      await queryInterface.sequelize.query(
        'UPDATE login_history SET authTokenHash = SHA2(authToken, 256), authToken = NULL WHERE authToken IS NOT NULL AND authTokenHash IS NULL'
      );
    }

    const loginIndexes = await queryInterface.showIndex('login_history');
    const loginIndexNames = new Set(loginIndexes.map((idx) => idx.name));

    if (!loginIndexNames.has('login_history_auth_token_hash_unique')) {
      await queryInterface.addIndex('login_history', ['authTokenHash'], {
        name: 'login_history_auth_token_hash_unique',
        unique: true,
      });
    }
    if (!loginIndexNames.has('login_history_message_idx')) {
      await queryInterface.addIndex('login_history', ['message'], {
        name: 'login_history_message_idx',
      });
    }
    if (!loginIndexNames.has('login_history_expires_at_idx')) {
      await queryInterface.addIndex('login_history', ['expiresAt'], {
        name: 'login_history_expires_at_idx',
      });
    }

    // 3. Expand `withdrawals.destinationAddress` to VARCHAR(128) for NANBTC & add `manual_review` status (CRIT-04)
    const withdrawalTable = await queryInterface.describeTable('withdrawals');
    if (withdrawalTable.destinationAddress) {
      await queryInterface.changeColumn('withdrawals', 'destinationAddress', {
        type: Sequelize.STRING(128),
        allowNull: false,
      });
    }
    if (withdrawalTable.status) {
      await queryInterface.changeColumn('withdrawals', 'status', {
        type: Sequelize.ENUM(
          'pending',
          'processing',
          'completed',
          'failed',
          'cancelled',
          'manual_review'
        ),
        allowNull: false,
        defaultValue: 'pending',
      });
    }

    // 4. Add CHECK (balance >= 0) constraints on `users` balance columns (HIGH-04)
    const balanceColumns = [
      'balanceXNO',
      'balanceBAN',
      'balanceXRO',
      'balanceANA',
      'balanceXDG',
      'balanceNANUSD',
      'balanceNANBTC',
    ];
    for (const col of balanceColumns) {
      const constraintName = `chk_users_${col}_non_negative`;
      try {
        await queryInterface.sequelize.query(
          `ALTER TABLE users ADD CONSTRAINT ${constraintName} CHECK (${col} >= 0)`
        );
      } catch (err) {
        // Ignore if constraint already exists
        const msg = err && err.message ? err.message : '';
        if (!msg.includes('Duplicate') && !msg.includes('already exists')) {
          throw err;
        }
      }
    }

    // 5. Make `sports_matches.liquidity` nullable so 0 does not bypass liquidity checks (LOW-03)
    const sportsMatchesTable = await queryInterface.describeTable('sports_matches');
    if (sportsMatchesTable.liquidity) {
      await queryInterface.changeColumn('sports_matches', 'liquidity', {
        type: Sequelize.DECIMAL(14, 2),
        allowNull: true,
        defaultValue: null,
      });
    }
  },

  async down(queryInterface, Sequelize) {
    const balanceColumns = [
      'balanceXNO',
      'balanceBAN',
      'balanceXRO',
      'balanceANA',
      'balanceXDG',
      'balanceNANUSD',
      'balanceNANBTC',
    ];
    for (const col of balanceColumns) {
      const constraintName = `chk_users_${col}_non_negative`;
      try {
        await queryInterface.sequelize.query(
          `ALTER TABLE users DROP CONSTRAINT ${constraintName}`
        );
      } catch {
        // Ignore if missing
      }
    }

    const sportsMatchesTable = await queryInterface.describeTable('sports_matches');
    if (sportsMatchesTable.liquidity) {
      await queryInterface.sequelize.query(
        'UPDATE sports_matches SET liquidity = 0 WHERE liquidity IS NULL'
      );
      await queryInterface.changeColumn('sports_matches', 'liquidity', {
        type: Sequelize.DECIMAL(14, 2),
        allowNull: false,
        defaultValue: 0,
      });
    }

    const withdrawalTable = await queryInterface.describeTable('withdrawals');
    if (withdrawalTable.destinationAddress) {
      await queryInterface.changeColumn('withdrawals', 'destinationAddress', {
        type: Sequelize.STRING(65),
        allowNull: false,
      });
    }
    if (withdrawalTable.status) {
      await queryInterface.changeColumn('withdrawals', 'status', {
        type: Sequelize.ENUM('pending', 'processing', 'completed', 'failed', 'cancelled'),
        allowNull: false,
        defaultValue: 'pending',
      });
    }

    const loginTable = await queryInterface.describeTable('login_history');
    if (loginTable.authTokenHash) {
      await queryInterface.removeColumn('login_history', 'authTokenHash');
    }

    const tables = await queryInterface.showAllTables();
    if (tables.includes('deposits')) {
      await queryInterface.dropTable('deposits');
    }
  },
};
