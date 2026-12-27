-- Local-dev bootstrap. Creates the least-privilege runtime login and a test database.
-- The runtime role is NOT a superuser and does not own tables, so row level security,
-- append-only grants and audit triggers apply to it. Migrations run as pontera_owner.
CREATE ROLE pontera_app_role NOLOGIN;
CREATE ROLE pontera_app LOGIN PASSWORD 'dev_app_password' IN ROLE pontera_app_role;
CREATE DATABASE pontera_test OWNER pontera_owner;
