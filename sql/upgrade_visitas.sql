-- Atualiza visitas para o contrato confirmado pelo frontend.
-- Execute depois de sql/upgrade_visitantes.sql.
-- O script interrompe sem alterar dados se ainda houver visitas gerais sem idoso.

BEGIN;

LOCK TABLE visits IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM visits WHERE patient_id IS NULL) THEN
    RAISE EXCEPTION
      'Há visitas sem idoso vinculado. Resolva ou remova esses registros antes de atualizar visits.';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM visits
    WHERE length(visitor_name) > 120
      OR length(document) > 40
      OR length(notes) > 500
  ) OR EXISTS (
    SELECT 1
    FROM visits AS visit
    JOIN visitors AS visitor ON visitor.id = visit.visitor_id
    WHERE length(visitor.phone) > 30
  ) THEN
    RAISE EXCEPTION
      'Há visitas com nome de visitante maior que 120 ou observação maior que 500 caracteres.';
  END IF;
END
$$;

ALTER TABLE visits ADD COLUMN IF NOT EXISTS status text;

UPDATE visits
SET status = CASE
  WHEN left_at IS NOT NULL THEN 'realizada'
  WHEN arrived_at IS NOT NULL THEN 'em_andamento'
  ELSE 'pendente'
END
WHERE status IS NULL;

CREATE TEMP TABLE visits_legacy_migration ON COMMIT DROP AS
SELECT id, status AS old_status, visit_type AS old_visit_type,
       relation AS old_relation, people_count AS old_people_count,
       visitor_id, scheduled_at, arrived_at, left_at, registered_by
FROM visits;

ALTER TABLE visits DROP CONSTRAINT IF EXISTS visits_check;
ALTER TABLE visits DROP CONSTRAINT IF EXISTS visits_people_count_positive;
ALTER TABLE visits DROP CONSTRAINT IF EXISTS visits_people_count_check;
ALTER TABLE visits DROP CONSTRAINT IF EXISTS visits_visit_type_patient;
ALTER TABLE visits DROP CONSTRAINT IF EXISTS visits_status_allowed;
ALTER TABLE visits DROP CONSTRAINT IF EXISTS visits_left_requires_arrival;

ALTER TABLE visits
  ADD COLUMN IF NOT EXISTS phone varchar(30),
  ADD COLUMN IF NOT EXISTS companions smallint,
  ADD COLUMN IF NOT EXISTS visit_start_at timestamptz,
  ADD COLUMN IF NOT EXISTS visit_end_at timestamptz,
  ADD COLUMN IF NOT EXISTS check_in_at timestamptz,
  ADD COLUMN IF NOT EXISTS check_out_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancel_reason varchar(500),
  ADD COLUMN IF NOT EXISTS created_by text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

UPDATE visits AS visit
SET phone = COALESCE(
      visit.phone,
      (SELECT visitor.phone FROM visitors AS visitor WHERE visitor.id = visit.visitor_id)
    ),
    relation = CASE lower(trim(visit.relation))
      WHEN 'filho' THEN 'Filho(a)'
      WHEN 'filha' THEN 'Filho(a)'
      WHEN 'filho(a)' THEN 'Filho(a)'
      WHEN 'neto' THEN 'Neto(a)'
      WHEN 'neta' THEN 'Neto(a)'
      WHEN 'neto(a)' THEN 'Neto(a)'
      WHEN 'cônjuge' THEN 'Cônjuge'
      WHEN 'conjuge' THEN 'Cônjuge'
      WHEN 'irmão' THEN 'Irmão(ã)'
      WHEN 'irmao' THEN 'Irmão(ã)'
      WHEN 'irmã' THEN 'Irmão(ã)'
      WHEN 'irma' THEN 'Irmão(ã)'
      WHEN 'irmão(ã)' THEN 'Irmão(ã)'
      WHEN 'sobrinho' THEN 'Sobrinho(a)'
      WHEN 'sobrinha' THEN 'Sobrinho(a)'
      WHEN 'sobrinho(a)' THEN 'Sobrinho(a)'
      WHEN 'amigo' THEN 'Amigo(a)'
      WHEN 'amiga' THEN 'Amigo(a)'
      WHEN 'amigo(a)' THEN 'Amigo(a)'
      WHEN 'representante legal' THEN 'Representante legal'
      ELSE 'Outro'
    END,
    companions = LEAST(3, GREATEST(COALESCE(visit.people_count, 1) - 1, 0)),
    visit_type = CASE WHEN visit.scheduled_at IS NOT NULL THEN 'agendada' ELSE 'avulsa' END,
    status = CASE visit.status
      WHEN 'pendente' THEN 'agendada'
      WHEN 'aprovada' THEN 'agendada'
      WHEN 'recusada' THEN 'cancelada'
      WHEN 'cancelada' THEN 'cancelada'
      WHEN 'em_andamento' THEN 'presente'
      WHEN 'realizada' THEN 'realizada'
      ELSE 'agendada'
    END,
    visit_start_at = COALESCE(visit.scheduled_at, visit.arrived_at, now()),
    visit_end_at = CASE
      WHEN visit.left_at > COALESCE(visit.scheduled_at, visit.arrived_at, now()) THEN visit.left_at
      ELSE COALESCE(visit.scheduled_at, visit.arrived_at, now()) + interval '1 hour'
    END,
    check_in_at = visit.arrived_at,
    check_out_at = visit.left_at,
    created_by = visit.registered_by;

ALTER TABLE visits
  ALTER COLUMN patient_id SET NOT NULL,
  ALTER COLUMN visitor_name TYPE varchar(120),
  ALTER COLUMN relation TYPE varchar(40),
  ALTER COLUMN relation SET NOT NULL,
  ALTER COLUMN document TYPE varchar(40),
  ALTER COLUMN companions SET DEFAULT 0,
  ALTER COLUMN companions SET NOT NULL,
  ALTER COLUMN visit_type TYPE varchar(10),
  ALTER COLUMN visit_type SET NOT NULL,
  ALTER COLUMN visit_type DROP DEFAULT,
  ALTER COLUMN status TYPE varchar(20),
  ALTER COLUMN status SET NOT NULL,
  ALTER COLUMN visit_start_at SET NOT NULL,
  ALTER COLUMN visit_end_at SET NOT NULL,
  ALTER COLUMN notes TYPE varchar(500),
  ALTER COLUMN created_by SET NOT NULL;

CREATE TABLE IF NOT EXISTS visit_history (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  visit_id text NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
  actor_id text NOT NULL REFERENCES users(id),
  action text NOT NULL,
  details jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO visit_history (visit_id, actor_id, action, details, created_at)
SELECT visit.id,
       COALESCE(log.user_id, visit.created_by),
       CASE log.action
         WHEN 'agendar' THEN 'scheduled'
         WHEN 'aprovar' THEN 'approved'
         WHEN 'recusar' THEN 'rejected'
         WHEN 'cancelar' THEN 'cancelled'
         WHEN 'registrar_entrada' THEN 'checked_in'
         WHEN 'registrar_saida' THEN 'checked_out'
         WHEN 'registrar_geral' THEN 'recorded'
         ELSE log.action
       END,
       COALESCE(log.payload, '{}'::jsonb) || jsonb_build_object('migrated', true),
       log.at
FROM audit_log AS log
JOIN visits AS visit ON visit.id = log.entity_id
WHERE log.entity = 'visita';

INSERT INTO visit_history (visit_id, actor_id, action, details)
SELECT legacy.id,
       legacy.registered_by,
       CASE legacy.old_status
         WHEN 'recusada' THEN 'rejected'
         WHEN 'cancelada' THEN 'cancelled'
         WHEN 'em_andamento' THEN 'checked_in'
         WHEN 'realizada' THEN 'checked_out'
         ELSE 'scheduled'
       END,
       jsonb_build_object(
         'migrated', true,
         'legacyStatus', legacy.old_status,
         'legacyVisitType', legacy.old_visit_type,
         'legacyRelation', legacy.old_relation,
         'legacyPeopleCount', legacy.old_people_count
       )
FROM visits_legacy_migration AS legacy
WHERE NOT EXISTS (
  SELECT 1 FROM visit_history AS history WHERE history.visit_id = legacy.id
);

ALTER TABLE visits
  ADD CONSTRAINT visits_companions_range CHECK (companions BETWEEN 0 AND 3),
  ADD CONSTRAINT visits_type_allowed CHECK (visit_type IN ('agendada', 'avulsa')),
  ADD CONSTRAINT visits_status_allowed CHECK (
    status IN ('agendada', 'presente', 'realizada', 'cancelada', 'nao_compareceu')
  ),
  ADD CONSTRAINT visits_visitor_name_length CHECK (length(trim(visitor_name)) BETWEEN 3 AND 120),
  ADD CONSTRAINT visits_time_order CHECK (visit_end_at > visit_start_at),
  ADD CONSTRAINT visits_check_in_required CHECK (status NOT IN ('presente', 'realizada') OR check_in_at IS NOT NULL),
  ADD CONSTRAINT visits_check_out_required CHECK (status <> 'realizada' OR check_out_at IS NOT NULL),
  ADD CONSTRAINT visits_check_out_after_check_in CHECK (check_out_at IS NULL OR check_in_at IS NOT NULL);

ALTER TABLE visits
  DROP COLUMN visitor_id,
  DROP COLUMN scheduled_at,
  DROP COLUMN people_count,
  DROP COLUMN arrived_at,
  DROP COLUMN left_at,
  DROP COLUMN registered_by;

CREATE INDEX IF NOT EXISTS visit_history_visit_created_at
  ON visit_history (visit_id, created_at DESC);

COMMIT;
