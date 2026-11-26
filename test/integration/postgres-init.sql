-- Deliberately restricted accounts used by driver transaction regressions.
CREATE TABLE public.myisam_fixture (
  id integer PRIMARY KEY,
  value varchar(255) NOT NULL
);
INSERT INTO public.myisam_fixture VALUES (1, 'seed');

CREATE ROLE fixture_writer LOGIN PASSWORD 'dbclient-fixture-writer';
CREATE ROLE fixture_readonly LOGIN PASSWORD 'dbclient-fixture-readonly';
GRANT CONNECT ON DATABASE shop TO fixture_writer, fixture_readonly;
GRANT USAGE ON SCHEMA public TO fixture_writer, fixture_readonly;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO fixture_writer;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO fixture_readonly;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO fixture_writer;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO fixture_readonly;
ALTER ROLE fixture_readonly SET default_transaction_read_only = on;
