const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : false,
  max: 10,
});

// Ensure every connection uses the isolated `dhas` schema
pool.on("connect", (client) => {
  client.query("SET search_path TO dhas, public");
});

pool.connect()
  .then((client) => {
    console.log("✅ PostgreSQL (Supabase - dhas schema) connected");
    client.release();
  })
  .catch((err) => {
    console.error("❌ PostgreSQL connection error:", err.message);
  });

/**
 * Translates common MySQL query syntax to PostgreSQL so existing
 * route/controller files continue working seamlessly.
 */
function translateSql(sql) {
  let q = sql.trim();

  // Strip backticks
  q = q.replace(/`/g, "");

  // Convert INSERT IGNORE INTO -> INSERT INTO ... ON CONFLICT DO NOTHING
  const isInsertIgnore = /^INSERT\s+IGNORE\s+INTO/i.test(q);
  if (isInsertIgnore) {
    q = q.replace(/^INSERT\s+IGNORE\s+INTO/i, "INSERT INTO");
  }

  // Convert MySQL ON DUPLICATE KEY UPDATE col = VALUES(col) -> PostgreSQL upsert
  if (/ON\s+DUPLICATE\s+KEY\s+UPDATE/i.test(q)) {
    // Handle user_profiles upsert (PK: user_id)
    if (/INSERT\s+INTO\s+user_profiles/i.test(q)) {
      q = q.replace(
        /ON\s+DUPLICATE\s+KEY\s+UPDATE[\s\S]*$/i,
        `ON CONFLICT (user_id) DO UPDATE SET
          phone = EXCLUDED.phone,
          dob = EXCLUDED.dob,
          gender = EXCLUDED.gender,
          blood_group = EXCLUDED.blood_group,
          height = EXCLUDED.height,
          weight = EXCLUDED.weight,
          conditions = EXCLUDED.conditions,
          emergency_contact = EXCLUDED.emergency_contact,
          profile_image = COALESCE(EXCLUDED.profile_image, user_profiles.profile_image)`
      );
    }
    // Handle reminder_logs upsert (UNIQUE: reminder_id, scheduled_time)
    else if (/INSERT\s+INTO\s+reminder_logs/i.test(q)) {
      q = q.replace(
        /ON\s+DUPLICATE\s+KEY\s+UPDATE[\s\S]*$/i,
        `ON CONFLICT (reminder_id, scheduled_time) DO UPDATE SET
          status = EXCLUDED.status,
          dose_label = EXCLUDED.dose_label`
      );
    }
    // Fallback generic ON DUPLICATE KEY UPDATE
    else {
      q = q.replace(/ON\s+DUPLICATE\s+KEY\s+UPDATE[\s\S]*$/i, "ON CONFLICT DO NOTHING");
    }
  } else if (isInsertIgnore) {
    q = q.replace(/;?\s*$/, " ON CONFLICT DO NOTHING");
  }

  // Common MySQL date/string functions -> PostgreSQL equivalents
  q = q.replace(/\bCURDATE\(\)/gi, "CURRENT_DATE");
  q = q.replace(/\bUNIX_TIMESTAMP\(\)/gi, "EXTRACT(EPOCH FROM NOW())::BIGINT");
  q = q.replace(
    /DATE_ADD\(\s*NOW\(\)\s*,\s*INTERVAL\s+\?\s+MINUTE\s*\)/gi,
    "NOW() + (? || ' minutes')::INTERVAL"
  );
  q = q.replace(
    /DATE_ADD\(\s*NOW\(\)\s*,\s*INTERVAL\s+(\d+)\s+MINUTE\s*\)/gi,
    "NOW() + INTERVAL '$1 minutes'"
  );
  q = q.replace(
    /DATE_SUB\(\s*NOW\(\)\s*,\s*INTERVAL\s+(\d+)\s+DAY\s*\)/gi,
    "NOW() - INTERVAL '$1 days'"
  );

  // Convert ? placeholders to $1, $2, ... (ignoring ? inside single quotes)
  let idx = 0;
  let inSingleQuote = false;
  let out = "";
  for (let i = 0; i < q.length; i++) {
    const ch = q[i];
    if (ch === "'" && q[i - 1] !== "\\") {
      inSingleQuote = !inSingleQuote;
      out += ch;
    } else if (ch === "?" && !inSingleQuote) {
      idx++;
      out += `$${idx}`;
    } else {
      out += ch;
    }
  }
  q = out;

  // Append RETURNING id on INSERT statements (except user_profiles which has user_id PK)
  if (
    /^INSERT\s+INTO/i.test(q) &&
    !/\bRETURNING\b/i.test(q) &&
    !/^INSERT\s+INTO\s+user_profiles\b/i.test(q)
  ) {
    q = q.replace(/;?\s*$/, " RETURNING *");
  }

  return q;
}

async function executeQuery(runner, sql, params = []) {
  const pgSql = translateSql(sql);
  const res = await runner.query(pgSql, params);

  if (/^SELECT\b/i.test(pgSql)) {
    return [res.rows, res.fields];
  }

  const firstRow = res.rows && res.rows[0] ? res.rows[0] : {};
  const meta = {
    insertId: firstRow.id ?? firstRow.user_id ?? null,
    affectedRows: res.rowCount || 0,
    changedRows: res.rowCount || 0,
  };
  return [meta, res.fields];
}

// Wrap a single client for transactions (beginTransaction / commit / rollback)
function wrapClient(client) {
  return {
    query: (sql, params) => executeQuery(client, sql, params),
    execute: (sql, params) => executeQuery(client, sql, params),
    beginTransaction: () => client.query("BEGIN"),
    commit: () => client.query("COMMIT"),
    rollback: () => client.query("ROLLBACK"),
    release: () => client.release(),
  };
}

const promiseApi = {
  query: (sql, params) => executeQuery(pool, sql, params),
  execute: (sql, params) => executeQuery(pool, sql, params),
  getConnection: async () => {
    const client = await pool.connect();
    await client.query("SET search_path TO dhas, public");
    return wrapClient(client);
  },
};

module.exports = {
  pool,
  promise: () => promiseApi,
  query: (sql, params, cb) => {
    if (typeof params === "function") {
      cb = params;
      params = [];
    }
    executeQuery(pool, sql, params)
      .then(([rows, fields]) => cb && cb(null, rows, fields))
      .catch((err) => cb && cb(err));
  },
};
