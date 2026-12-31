-- Add a public 5 digit enquiry number, customer/category linkage, resolution action,
-- customer email delivery state, and an audit trail that supports guest submissions.
ALTER TABLE contact_enquiries
  ADD COLUMN enquiry_number CHAR(5) CHARACTER SET ascii COLLATE ascii_bin NULL AFTER id,
  ADD COLUMN customer_id CHAR(36) CHARACTER SET ascii NULL AFTER enquiry_number,
  ADD COLUMN category VARCHAR(40) NOT NULL DEFAULT 'General Enquiry' AFTER department_name,
  ADD COLUMN resolution_action VARCHAR(30) NULL AFTER status,
  ADD COLUMN customer_notification_status ENUM('Sent','Failed','Not configured') NOT NULL DEFAULT 'Not configured' AFTER notification_status,
  ADD CONSTRAINT contact_enquiries_customer_fk FOREIGN KEY(customer_id) REFERENCES users(id) ON DELETE SET NULL,
  ADD CONSTRAINT contact_enquiries_category_valid CHECK(category IN ('Product Enquiries','Business Partnerships','Order Assistance','General Enquiry')),
  ADD CONSTRAINT contact_enquiries_action_valid CHECK(resolution_action IS NULL OR resolution_action IN ('Resolved','Refund Initiated','Replacement','Voucher'));

UPDATE contact_enquiries
SET category = CASE
  WHEN LOWER(department_name) LIKE '%product%' THEN 'Product Enquiries'
  WHEN LOWER(department_name) LIKE '%business%' OR LOWER(department_name) LIKE '%partner%' THEN 'Business Partnerships'
  WHEN LOWER(department_name) LIKE '%order%' OR LOWER(department_name) LIKE '%delivery%' OR LOWER(department_name) LIKE '%return%' OR LOWER(department_name) LIKE '%refund%' THEN 'Order Assistance'
  ELSE 'General Enquiry'
END;

-- Existing records are assigned stable, unique public numbers in creation order.
UPDATE contact_enquiries e
JOIN (
  SELECT id, ROW_NUMBER() OVER (ORDER BY created_at,id) AS seq
  FROM contact_enquiries
) ranked ON ranked.id=e.id
SET e.enquiry_number=LPAD(ranked.seq,5,'0');

ALTER TABLE contact_enquiries
  MODIFY enquiry_number CHAR(5) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  MODIFY status VARCHAR(30) NOT NULL DEFAULT 'New',
  ADD UNIQUE INDEX contact_enquiries_public_number(enquiry_number),
  ADD INDEX contact_enquiries_customer(customer_id,created_at,id);

UPDATE contact_enquiries SET resolution_action='Resolved',status='Closed' WHERE status='Resolved';
UPDATE contact_enquiry_events SET previous_status='Closed' WHERE previous_status='Resolved';
UPDATE contact_enquiry_events SET next_status='Closed' WHERE next_status='Resolved';

CREATE TABLE contact_enquiry_sequence (
  id TINYINT UNSIGNED PRIMARY KEY,
  next_number INT UNSIGNED NOT NULL,
  CHECK(id=1),
  CHECK(next_number BETWEEN 1 AND 100000)
) ENGINE=InnoDB;
INSERT INTO contact_enquiry_sequence(id,next_number)
SELECT 1,COUNT(*)+1 FROM contact_enquiries;

ALTER TABLE contact_enquiry_events
  MODIFY admin_id CHAR(36) CHARACTER SET ascii NULL,
  MODIFY previous_status VARCHAR(30) NULL,
  MODIFY next_status VARCHAR(30) NOT NULL,
  ADD COLUMN event_type ENUM('Submitted','Updated') NOT NULL DEFAULT 'Updated' AFTER admin_id,
  ADD COLUMN resolution_action VARCHAR(30) NULL AFTER next_status,
  ADD COLUMN admin_note TEXT NULL AFTER resolution_action,
  ADD CONSTRAINT contact_enquiry_events_action_valid CHECK(resolution_action IS NULL OR resolution_action IN ('Resolved','Refund Initiated','Replacement','Voucher'));

ALTER TABLE contact_enquiries
  ADD CONSTRAINT contact_enquiries_status_valid CHECK(status IN ('New','In Progress','Waiting for Customer','Closed'));
ALTER TABLE contact_enquiry_events
  ADD CONSTRAINT contact_enquiry_events_status_valid CHECK(next_status IN ('New','In Progress','Waiting for Customer','Closed') AND (previous_status IS NULL OR previous_status IN ('New','In Progress','Waiting for Customer','Closed')));

INSERT INTO contact_enquiry_events(id,enquiry_id,admin_id,event_type,previous_status,next_status,resolution_action,admin_note,created_at)
SELECT UUID(),id,NULL,'Submitted',NULL,status,resolution_action,NULL,created_at FROM contact_enquiries;
