-- Brand culture invite: a 1:1 Teams message to every new rep, from the person
-- who runs the 30-minute brand culture meeting (not from the admin account).
-- Fired by "Welcome message sent" (welcome_done → teams.brand_culture_invite).
--
-- Ships OFF. brand_culture_invite_mode: "off" | "test" (test reps only) | "on".
-- brand_culture_sender_upn: the sender's Microsoft account; set it before their
-- one-time sign-in. Both are edited in Onboarding Setup → App Settings, and the
-- wording in Onboarding Setup → Messages.
insert into onboarding.app_settings (key, value) values
  ('brand_culture_invite_mode', '"off"'::jsonb),
  ('brand_culture_sender_upn', '""'::jsonb),
  ('brand_culture_sender_name', '""'::jsonb)
on conflict (key) do nothing;

insert into onboarding.message_templates (key, channel, subject, body, description) values
  ('teams.brand_culture_invite', 'teams', null,
   'Hi {{first_name}}, I''m {{sender_name}} from the Rock N Block back office. Welcome to the {{territory}} team!<br><br>I''d like to set up a 30-minute meeting with you to talk about our brand culture: who we are, how we work, and what we want every customer to experience.<br><br>What day and time work best for you this week or next? Reply here and I''ll send you the invite.',
   '1:1 message asking the new rep for a 30-minute brand culture meeting. Sent from the brand_culture_sender_upn account when the welcome is ticked.')
on conflict (key) do nothing;
