'use strict';

const { initDb, closeDb } = require('../database/db');
const { reset2faCli } = require('../admin/auth');

initDb();
reset2faCli();
closeDb();

console.log('Admin 2FA has been disabled and all active sessions cleared.');
