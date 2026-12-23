-- What the fixes change in the database. Run once, before the new version starts.
-- Everybody has to sign in again: the old sign-ins were kept in readable form.
delete from sessions;
alter table sessions rename column token to token_hash;
alter table sessions alter column expires_at set not null;

-- Wrong passwords are counted for each IP address they come from.
delete from failed_sign_ins;
alter table failed_sign_ins add column id serial primary key, add column ip text not null;
create index failed_sign_ins_recent on failed_sign_ins (ip, at);

-- One place per person and class, whatever the app does.
create unique index one_place_per_person on bookings (customer_id, class_id);
