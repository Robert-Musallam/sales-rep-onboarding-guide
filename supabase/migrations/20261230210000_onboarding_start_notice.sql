-- "A new rep started onboarding": automated 1:1 Teams message from the admin
-- account to the person who runs the brand culture meeting, queued by the worker
-- (sweepOnboardingStartNotices) for every rep registered, whichever form was used.
--
-- Ships OFF. onboarding_start_notice_since: "" = off; a timestamp = on for reps
-- registered after it. Edited in Onboarding Setup → App Settings; the wording in
-- Onboarding Setup → Messages.
insert into onboarding.app_settings (key, value) values
  ('onboarding_start_notice_since', '""'::jsonb),
  ('onboarding_start_notice_to_upn', '""'::jsonb),
  ('onboarding_start_notice_to_name', '""'::jsonb)
on conflict (key) do nothing;

insert into onboarding.message_templates (key, channel, subject, body, description) values
  ('teams.notify_onboarding_start', 'teams', null,
   '🤖 <b>Automated message</b><br><br>Hi {{recipient_name}}, a new rep just started onboarding:<br><br><b>Rep:</b> {{rep_name}}<br><b>Location:</b> {{territory}}<br><b>Manager:</b> {{manager_name}}<br><b>Expected start:</b> {{expected_start}}<br><br>There is nothing you need to do yet. When the rep''s Teams account is ready and the welcome goes out, your message asking for the 30-minute brand culture meeting is sent to them automatically.',
   'Automated 1:1 notice to onboarding_start_notice_to_upn, from the admin account, when a new rep is registered.')
on conflict (key) do nothing;
