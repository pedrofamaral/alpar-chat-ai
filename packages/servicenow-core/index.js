'use strict';

// servicenow-core — ponto único de acesso ao ServiceNow para o alpar-chat.
// Unifica o que estava duplicado entre servicenow-catalog e servicenow-slm.
module.exports = {
  api: require('./api-client'),
  updateSet: require('./update-set'),
};
