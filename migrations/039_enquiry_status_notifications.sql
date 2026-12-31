ALTER TABLE contact_enquiries
  ADD COLUMN status_notification_status ENUM('Sent','Failed','Not configured','Not sent') NOT NULL DEFAULT 'Not sent' AFTER customer_notification_status,
  ADD COLUMN status_notification_sent_at TIMESTAMP NULL AFTER status_notification_status;
