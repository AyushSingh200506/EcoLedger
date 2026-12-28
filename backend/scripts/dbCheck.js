// This command deliberately does not load .env files, application models,
// connectDB(), or any initialization or migration code.
const { DiagnosticError, diagnoseMongo, diagnoseLocal } = require('../src/services/databaseDiagnostics');

async function main(args = process.argv.slice(2)) {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--local')) {
    throw new DiagnosticError('USAGE', 'Usage: node scripts/dbCheck.js [--local]');
  }
  const report = args[0] === '--local'
    ? await diagnoseLocal()
    : await diagnoseMongo({
      uri: process.env.MONGODB_DIAGNOSTICS_URI,
      database: process.env.MONGODB_DIAGNOSTICS_DB,
    });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 2;
}

if (require.main === module) {
  main().catch(error => {
    const safe = error instanceof DiagnosticError ? error : new DiagnosticError(
      'DIAGNOSTIC_FAILED', 'Read-only database inspection failed.');
    console.error(`[DB Check ${safe.code}] ${safe.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main };
