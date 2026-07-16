'use strict';

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const config = {
  GROQ_API_KEY: process.env.GROQ_API_KEY || '',
  DEEPGRAM_API_KEY: process.env.DEEPGRAM_API_KEY || '',
  ASTERISK_AMI_HOST: process.env.ASTERISK_AMI_HOST || '127.0.0.1',
  ASTERISK_AMI_PORT: parseInt(process.env.ASTERISK_AMI_PORT || '5038', 10),
  ASTERISK_AMI_USER: process.env.ASTERISK_AMI_USER || 'admin',
  ASTERISK_AMI_SECRET: process.env.ASTERISK_AMI_SECRET || '',
  WSS_PORT: parseInt(process.env.WSS_PORT || '8080', 10),
  WSS_HOST: process.env.WSS_HOST || '127.0.0.1',
  RECORDINGS_DIR:
    process.env.RECORDINGS_DIR ||
    path.resolve(__dirname, 'recordings'),
  DEBUG_AMI: process.env.DEBUG_AMI === 'true',
  TRANSFER_EXTENSION: process.env.TRANSFER_EXTENSION || '1000',
  TRANSFER_CONTEXT: process.env.TRANSFER_CONTEXT || 'from-internal',
};

module.exports = config;
