-- Atualiza o modelo de emergências sem apagar os chamados existentes.
BEGIN;

LOCK TABLE public.emergencies IN ACCESS EXCLUSIVE MODE;

ALTER TABLE public.emergencies
  ADD COLUMN IF NOT EXISTS type text,
  ADD COLUMN IF NOT EXISTS severity text,
  ADD COLUMN IF NOT EXISTS location text,
  ADD COLUMN IF NOT EXISTS triggered_by_id text REFERENCES public.users(id),
  ADD COLUMN IF NOT EXISTS triggered_at timestamptz,
  ADD COLUMN IF NOT EXISTS responsible_id text REFERENCES public.users(id),
  ADD COLUMN IF NOT EXISTS destination text,
  ADD COLUMN IF NOT EXISTS outcome text,
  ADD COLUMN IF NOT EXISTS closure_summary text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.emergencies DROP CONSTRAINT IF EXISTS emergencies_status_check;

UPDATE public.emergencies
SET type = COALESCE(type, kind),
    severity = COALESCE(severity, 'moderada'),
    location = COALESCE(location, 'Não informado'),
    triggered_by_id = COALESCE(triggered_by_id, opened_by),
    triggered_at = COALESCE(triggered_at, opened_at),
    status = CASE status
      WHEN 'encerrada' THEN 'resolvida'
      ELSE status
    END,
    closed_at = CASE WHEN status = 'encerrada' THEN COALESCE(closed_at, opened_at, now()) ELSE closed_at END,
    outcome = CASE WHEN status = 'encerrada' THEN 'Não informado (registro legado)' ELSE outcome END,
    closure_summary = CASE
      WHEN status = 'encerrada' THEN 'Chamado encerrado antes da implantação do histórico.'
      ELSE closure_summary
    END;

ALTER TABLE public.emergencies
  ALTER COLUMN type SET NOT NULL,
  ALTER COLUMN severity SET NOT NULL,
  ALTER COLUMN location SET NOT NULL,
  ALTER COLUMN triggered_by_id SET NOT NULL,
  ALTER COLUMN triggered_at SET NOT NULL;

CREATE TABLE IF NOT EXISTS public.emergency_events (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  emergency_id text NOT NULL REFERENCES public.emergencies(id) ON DELETE CASCADE,
  type text NOT NULL,
  description text NOT NULL,
  actor_id text NOT NULL REFERENCES public.users(id),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb
);

INSERT INTO public.emergency_events (emergency_id, type, description, actor_id, occurred_at, metadata)
SELECT emergency.id,
       'acionamento',
       emergency.description,
       emergency.triggered_by_id,
       emergency.triggered_at,
       jsonb_build_object('migrated', true)
FROM public.emergencies AS emergency
WHERE NOT EXISTS (
  SELECT 1 FROM public.emergency_events AS event WHERE event.emergency_id = emergency.id
);

INSERT INTO public.emergency_events (emergency_id, type, description, actor_id, occurred_at, metadata)
SELECT emergency.id,
       CASE WHEN emergency.status = 'resolvida' THEN 'encerramento' ELSE 'atendimento_assumido' END,
       CASE WHEN emergency.status = 'resolvida'
         THEN emergency.closure_summary
         ELSE 'Atendimento em andamento antes da implantação do histórico.'
       END,
       emergency.triggered_by_id,
       COALESCE(emergency.closed_at, emergency.updated_at),
       jsonb_build_object('migrated', true, 'legacyStatus', emergency.status)
FROM public.emergencies AS emergency
WHERE emergency.status IN ('em_atendimento', 'resolvida')
  AND NOT EXISTS (
    SELECT 1
    FROM public.emergency_events AS event
    WHERE event.emergency_id = emergency.id
      AND event.type IN ('atendimento_assumido', 'encerramento')
  );

ALTER TABLE public.emergencies
  ALTER COLUMN status SET DEFAULT 'aberta';

ALTER TABLE public.emergencies
  ADD CONSTRAINT emergencies_severity_allowed CHECK (severity IN ('critica', 'alta', 'moderada')),
  ADD CONSTRAINT emergencies_status_allowed CHECK (
    status IN ('aberta', 'em_atendimento', 'encaminhada', 'resolvida')
  ),
  ADD CONSTRAINT emergencies_closed_fields CHECK (
    (status = 'resolvida' AND closed_at IS NOT NULL AND outcome IS NOT NULL AND closure_summary IS NOT NULL)
    OR (status <> 'resolvida' AND closed_at IS NULL)
  );

ALTER TABLE public.emergencies
  DROP COLUMN IF EXISTS kind,
  DROP COLUMN IF EXISTS opened_at,
  DROP COLUMN IF EXISTS opened_by;

CREATE INDEX IF NOT EXISTS emergency_events_emergency_occurred_at
  ON public.emergency_events (emergency_id, occurred_at DESC);

COMMIT;
