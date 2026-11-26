-- Deliberately restricted accounts used by driver transaction regressions.
CREATE TABLE myisam_fixture (
  id INT PRIMARY KEY,
  value VARCHAR(255) NOT NULL
) ENGINE=MyISAM;
INSERT INTO myisam_fixture VALUES (1, 'seed');

CREATE USER IF NOT EXISTS 'fixture_writer'@'%' IDENTIFIED BY 'dbclient-fixture-writer';
CREATE USER IF NOT EXISTS 'fixture_readonly'@'%' IDENTIFIED BY 'dbclient-fixture-readonly';
GRANT SELECT, INSERT, UPDATE, DELETE ON shop.* TO 'fixture_writer'@'%';
GRANT SELECT ON shop.* TO 'fixture_readonly'@'%';
GRANT SELECT (PROCESSLIST_ID, ATTR_NAME, ATTR_VALUE) ON performance_schema.session_account_connect_attrs TO 'fixture_readonly'@'%';
GRANT SELECT (THREAD_ID, PROCESSLIST_ID) ON performance_schema.threads TO 'fixture_readonly'@'%';
-- MySQL 8 provides per-thread system variables. The MariaDB fixture does not expose this table.
/*!80000 GRANT SELECT (THREAD_ID, VARIABLE_NAME, VARIABLE_VALUE) ON performance_schema.variables_by_thread TO 'fixture_readonly'@'%' */;
FLUSH PRIVILEGES;
