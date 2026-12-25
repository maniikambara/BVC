//! MySQL/MariaDB connection pool. Tables are in `server/migrations/`.

use std::time::Duration;

use anyhow::{ensure, Context, Result};
use sqlx::mysql::{MySqlConnectOptions, MySqlPool, MySqlPoolOptions, MySqlSslMode};

use crate::config::DbConfig;

pub async fn connect(cfg: &DbConfig) -> Result<MySqlPool> {
    let mut opts = MySqlConnectOptions::new()
        .host(&cfg.host)
        .port(cfg.port)
        .username(&cfg.username)
        .password(&cfg.password)
        .database(&cfg.database);

    opts = match &cfg.ca_cert {
        // With a CA, require TLS and check both the certificate and the host name.
        Some(ca) => {
            ensure!(
                std::path::Path::new(ca).is_file(),
                "CA_CERT does not point to a file (relative paths start at the folder you run the server from)"
            );
            opts.ssl_mode(MySqlSslMode::VerifyIdentity).ssl_ca(ca)
        }
        None => opts.ssl_mode(MySqlSslMode::Preferred),
    };

    let pool = MySqlPoolOptions::new()
        .max_connections(10)
        .min_connections(1)
        .acquire_timeout(Duration::from_secs(10))
        .connect_with(opts)
        .await
        .context("could not connect to the database (check DB_* and CA_CERT in .env)")?;

    // Say which step was missed now, instead of failing on the first login.
    sqlx::query("SELECT u.email, u.avatar_version, u.friend_code, m.body, n.kind FROM users u
         LEFT JOIN messages m ON m.sender_id = u.id LEFT JOIN notifications n ON n.user_id = u.id LIMIT 0")
        .execute(&pool)
        .await
        .context("the database tables are missing or old: run the files in server/migrations/ in order")?;
    fill_friend_codes(&pool).await?;
    Ok(pool)
}

/// Accounts from before friend codes existed get one.
async fn fill_friend_codes(pool: &MySqlPool) -> Result<()> {
    let missing: Vec<(u64,)> = sqlx::query_as("SELECT id FROM users WHERE friend_code IS NULL")
        .fetch_all(pool)
        .await?;
    for (id,) in missing {
        sqlx::query("UPDATE users SET friend_code = ?, updated_at = updated_at WHERE id = ?")
            .bind(crate::auth::new_friend_code())
            .bind(id)
            .execute(pool)
            .await?;
    }
    Ok(())
}
