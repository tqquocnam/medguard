BEGIN;

INSERT INTO validation.rules
  (code, name, description, rule_type, enabled, severity, priority, config,
   validator_key, source_xml, target_xml, category, required, blocks_ok)
SELECT 'OUTPATIENT_TREATMENT_TIME',
  'Thời gian dịch vụ ngoài khoảng vào–ra',
  'Kiểm tra giờ y lệnh, thực hiện và kết quả XML3 trong khoảng giờ vào–ra XML1 của hồ sơ ngoại trú.',
  base.rule_type, TRUE, 'ERROR', base.priority + 1, '{}'::jsonb,
  'OUTPATIENT_TREATMENT_TIME', 'XML3', 'XML1', base.category, TRUE, TRUE
FROM validation.rules AS base
WHERE base.code = 'ORDER_TIME_SEQUENCE'
  AND NOT EXISTS (
    SELECT 1 FROM validation.rules
    WHERE validator_key = 'OUTPATIENT_TREATMENT_TIME'
  )
ON CONFLICT (code) DO NOTHING;

COMMIT;
