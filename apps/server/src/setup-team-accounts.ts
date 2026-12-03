import 'dotenv/config';
import { pool, withTransaction } from './db.js';
import { config } from './config.js';
import { runMigrations } from './migrate.js';
import { hashPassword, verifyPassword } from './lib/password.js';
import { loadTeamAccountByLogin } from './lib/team-accounts.js';

const FRD_USERNAME = 'frd@kawmanexact.com';
const ARD_USERNAME = 'ard@kawmanexact.com';
const PASSWORD = 'Kawmanexact.com';

async function setupTeamAccounts() {
  console.log('Running migrations...');
  await runMigrations();

  console.log('Hashing password...');
  const passwordHash = await hashPassword(PASSWORD);

  console.log('Updating team accounts...');
  await withTransaction(async (client) => {
    // Update FRD team account
    const frdResult = await client.query(
      `UPDATE team_accounts 
       SET username = $1, email = $1, password_hash = $2, is_active = TRUE, must_change_password = FALSE, 
           failed_login_count = 0, locked_until = NULL
       WHERE team = 'FRD'
       RETURNING id, team, username, email, is_active`,
      [FRD_USERNAME, passwordHash]
    );
    console.log('FRD team account updated:', frdResult.rows[0]);

    // Update ARD team account
    const ardResult = await client.query(
      `UPDATE team_accounts 
       SET username = $1, email = $1, password_hash = $2, is_active = TRUE, must_change_password = FALSE, 
           failed_login_count = 0, locked_until = NULL
       WHERE team = 'ARD'
       RETURNING id, team, username, email, is_active`,
      [ARD_USERNAME, passwordHash]
    );
    console.log('ARD team account updated:', ardResult.rows[0]);
  });

  console.log('\nTesting login...');
  
  // Test FRD login
  const frdAccount = await loadTeamAccountByLogin(FRD_USERNAME);
  if (frdAccount) {
    const frdPasswordOk = await verifyPassword(frdAccount.password_hash, PASSWORD);
    console.log(`FRD login test: ${frdPasswordOk ? 'SUCCESS' : 'FAILED'}`);
  } else {
    console.log('FRD login test: FAILED - Account not found');
  }

  // Test ARD login
  const ardAccount = await loadTeamAccountByLogin(ARD_USERNAME);
  if (ardAccount) {
    const ardPasswordOk = await verifyPassword(ardAccount.password_hash, PASSWORD);
    console.log(`ARD login test: ${ardPasswordOk ? 'SUCCESS' : 'FAILED'}`);
  } else {
    console.log('ARD login test: FAILED - Account not found');
  }

  console.log('\nDone!');
  await pool.end();
}

setupTeamAccounts()
  .catch((err) => {
    console.error('Error:', err);
    process.exitCode = 1;
  });