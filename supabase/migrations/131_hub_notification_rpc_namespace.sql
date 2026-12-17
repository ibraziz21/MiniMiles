-- Preserve Platform outbox RPCs; move only the old Hub inbox overloads.
-- 130 now creates the namespaced functions on a fresh install. This upgrade
-- also works if the original 130 was already applied and is not replayed.
DO $migration$
DECLARE definition text;
BEGIN
  IF to_regprocedure('public.claim_notification_event_jobs(integer,text,interval)') IS NOT NULL THEN
    SELECT pg_get_functiondef('public.claim_notification_event_jobs(integer,text,interval)'::regprocedure) INTO definition;
    EXECUTE replace(definition,'public.claim_notification_event_jobs(', 'public.claim_hub_notification_event_jobs(');
    DROP FUNCTION public.claim_notification_event_jobs(integer,text,interval);
  END IF;
  IF to_regprocedure('public.complete_notification_event_job(uuid,uuid,boolean,text,text,uuid)') IS NOT NULL THEN
    SELECT pg_get_functiondef('public.complete_notification_event_job(uuid,uuid,boolean,text,text,uuid)'::regprocedure) INTO definition;
    EXECUTE replace(definition,'public.complete_notification_event_job(', 'public.complete_hub_notification_event_job(');
    DROP FUNCTION public.complete_notification_event_job(uuid,uuid,boolean,text,text,uuid);
  END IF;
  IF to_regprocedure('public.claim_hub_notification_event_jobs(integer,text,interval)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.claim_hub_notification_event_jobs(integer,text,interval) FROM PUBLIC,anon,authenticated;
    GRANT EXECUTE ON FUNCTION public.claim_hub_notification_event_jobs(integer,text,interval) TO service_role;
  END IF;
  IF to_regprocedure('public.complete_hub_notification_event_job(uuid,uuid,boolean,text,text,uuid)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.complete_hub_notification_event_job(uuid,uuid,boolean,text,text,uuid) FROM PUBLIC,anon,authenticated;
    GRANT EXECUTE ON FUNCTION public.complete_hub_notification_event_job(uuid,uuid,boolean,text,text,uuid) TO service_role;
  END IF;
END $migration$;
