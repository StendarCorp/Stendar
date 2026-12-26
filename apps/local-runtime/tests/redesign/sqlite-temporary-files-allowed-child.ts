import Database from 'better-sqlite3-multiple-ciphers';

const { pragma } = Database.prototype;

Database.prototype.pragma = function (source, options) {
  return pragma.call(
    this,
    source === 'temp_store = MEMORY' ? 'temp_store = FILE' : source,
    options,
  );
};
