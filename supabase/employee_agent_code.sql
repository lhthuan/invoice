-- Mã Agent (NextX) cho nhân viên lập đơn — nguồn: "Mã nhân viên.xlsx" (Danh sách Agent).
-- Chạy trong Supabase › SQL Editor. Chạy lại nhiều lần vẫn an toàn.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS agent_code TEXT DEFAULT '';

UPDATE employees SET agent_code = v.code
FROM (VALUES
  ('nguyễn thị hồng chúc',      'NS0074'),
  ('nguyễn thị mộng cầm',       'NS4966'),
  ('bùi hồng ni',               'NS1666'),
  ('võ thị bích trâm',          'NS0443'),  -- file Agent ghi "Võ Thị Bích Trăm"
  ('võ thị bích trăm',          'NS0443'),
  ('huỳnh hồng nhung',          'NS0885'),
  ('nguyễn trần nguyệt quế',    'NS0906'),
  ('lê hải vân',                'NS1466')
) AS v(name, code)
WHERE lower(btrim(employees.name)) = v.name;

-- Kiểm tra: nhân viên nào vẫn chưa có mã Agent (cần nhập tay trong app › Nhân viên)
SELECT name, role, agent_code FROM employees ORDER BY (agent_code IS NULL OR agent_code = ''), name;
