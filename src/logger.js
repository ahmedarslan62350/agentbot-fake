'use strict';

function ts() {
  return new Date().toISOString();
}

function log(channel, message) {
  const prefix = channel ? `[CALL ${channel}]` : '[CALL]';
  console.log(`${ts()} ${prefix} ${message}`);
}

function info(message) {
  console.log(`${ts()} ${message}`);
}

function error(message, err) {
  if (err) {
    console.error(`${ts()} ERROR ${message}`, err.message || err);
  } else {
    console.error(`${ts()} ERROR ${message}`);
  }
}

module.exports = { log, info, error };
