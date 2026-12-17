const session = require('./session');
const networkOrigin = require('./networkOrigin');
const deviceRegistry = require('./deviceRegistry');
const accessControl = require('./accessControl');
const vaultPaths = require('./vaultPaths');
const tlsCert = require('./tlsCert');
const httpHardening = require('./httpHardening');
const auditLog = require('./auditLog');
const shareLinks = require('./shareLinks');

module.exports = {
  ...session,
  ...networkOrigin,
  ...deviceRegistry,
  ...accessControl,
  ...vaultPaths,
  ...tlsCert,
  ...httpHardening,
  ...auditLog,
  ...shareLinks,
};
