import mysql from "mysql2/promise";

export function dbOptions(config) {
  return {
    host: config.DB_HOST,
    port: config.DB_PORT,
    database: config.DB_NAME,
    user: config.DB_USER,
    password: config.DB_PASSWORD,
    charset: "utf8mb4",
    timezone: "Z",
    ssl: config.DB_SSL === "true" ? { rejectUnauthorized: true } : undefined,
    multipleStatements: false,
  };
}

export function createPool(config) {
  return mysql.createPool({
    ...dbOptions(config),
    connectionLimit: config.DB_POOL_SIZE,
    waitForConnections: true,
    queueLimit: 100,
    enableKeepAlive: true,
  });
}

export async function assertMySql(connection) {
  const [[row]] = await connection.query("SELECT VERSION() version");
  const maria = /mariadb/i.test(row.version);
  const match = (
    maria ? /(\d+)\.(\d+)\.(\d+)-MariaDB/i : /^(\d+)\.(\d+)\.(\d+)/
  ).exec(row.version);
  if (!match) throw new Error("Unsupported database version.");
  const major = Number(match[1]),
    minor = Number(match[2]),
    patch = Number(match[3]);
  const supported = maria
    ? major > 10 || (major === 10 && minor >= 6)
    : major > 8 || (major === 8 && (minor > 0 || patch >= 16));
  if (!supported)
    throw new Error("ESSRA requires MySQL 8.0.16+ or MariaDB 10.6+.");
}

export async function transaction(pool, operation) {
  // Callbacks contain only database work; retry a complete rolled-back transaction.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const result = await operation(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      if (
        ["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT", "ER_CHECKREAD"].includes(error.code) &&
        attempt < 2
      )
        continue;
      throw error;
    } finally {
      connection.release();
    }
  }
}
