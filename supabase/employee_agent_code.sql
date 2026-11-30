-- Mã Agent / mã nhân sự (NextX) cho nhân viên lập đơn — nguồn: "Mã nhân viên.xlsx" (Danh sách Agent).
-- Chạy trong Supabase › SQL Editor. Chạy lại nhiều lần vẫn an toàn.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS agent_code TEXT DEFAULT '';

-- Bảng đối chiếu từ file Agent: ưu tiên khớp theo SĐT (9 số cuối), nếu không có thì khớp theo họ tên.
WITH src(code, name, phone) AS (VALUES
  ('NS0074', 'nguyễn thị hồng chúc',   '0908937512'),
  ('NS4966', 'nguyễn thị mộng cầm',    '0352801528'),
  ('NS1666', 'bùi hồng ni',            '0774833266'),
  ('NS0443', 'võ thị bích trăm',       '0334919882'),
  ('NS0443', 'võ thị bích trâm',       '0334919882'),  -- tên cũ viết sai trong app, được chuẩn hóa bên dưới
  ('NS0885', 'huỳnh hồng nhung',       ''),
  ('NS0906', 'nguyễn trần nguyệt quế', '0778131423'),
  ('NS1466', 'lê hải vân',             '0379537696')
),
hit AS (
  SELECT DISTINCT ON (e.id) e.id, s.code
  FROM employees e
  JOIN src s ON
       (s.phone <> '' AND right(regexp_replace(coalesce(e.phone, ''), '\D', '', 'g'), 9) = right(s.phone, 9))
    OR lower(btrim(e.name)) = s.name
  ORDER BY e.id, (s.phone <> '' AND right(regexp_replace(coalesce(e.phone, ''), '\D', '', 'g'), 9) = right(s.phone, 9)) DESC
)
UPDATE employees SET agent_code = hit.code FROM hit WHERE employees.id = hit.id;

-- Chuẩn hóa tên theo hồ sơ nhân sự: "Võ Thị Bích Trăm" (mã NS0443). Đơn cũ trỏ tới nhân viên bằng id nên tự hiện tên mới.
UPDATE employees SET name = 'Võ Thị Bích Trăm' WHERE agent_code = 'NS0443' AND name <> 'Võ Thị Bích Trăm';

-- Kiểm tra: nhân viên nào vẫn chưa có mã (cần nhập tay trong app › Nhân viên)
SELECT name, phone, role, agent_code FROM employees ORDER BY (agent_code IS NULL OR agent_code = ''), name;
