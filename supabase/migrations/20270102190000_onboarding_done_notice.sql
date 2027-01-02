-- "The rep finished onboarding": second automated 1:1 Teams message from the admin
-- account to the person who runs the brand culture meeting. Queued by the worker
-- once their brand culture invite to the rep has gone out, so it confirms that too.
-- Same recipient as the start notice (onboarding_start_notice_to_upn / _to_name).
--
-- Ships OFF. onboarding_done_notice_mode: "off" | "on". Never for test reps.
insert into onboarding.app_settings (key, value) values
  ('onboarding_done_notice_mode', '"off"'::jsonb)
on conflict (key) do nothing;

insert into onboarding.message_templates (key, channel, subject, body, description) values
  ('teams.notify_onboarding_done', 'teams', null,
   '🤖 <b>Automated message</b><br><br>Hi {{recipient_name}}, this rep just finished onboarding:<br><br><b>Rep:</b> {{rep_name}}<br><b>Location:</b> {{territory}}<br><b>Manager:</b> {{manager_name}}<br><br>Your Teams message asking for the 30-minute brand culture meeting was sent to them automatically. Please watch for their reply and send the invite.',
   'Automated 1:1 notice to onboarding_start_notice_to_upn, from the admin account, after the brand culture invite went out.')
on conflict (key) do nothing;
