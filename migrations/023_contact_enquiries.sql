CREATE TABLE enquiry_departments (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 name VARCHAR(100) NOT NULL UNIQUE,
 description VARCHAR(300) NOT NULL DEFAULT '',
 sort_order SMALLINT UNSIGNED NOT NULL DEFAULT 0,
 active BOOLEAN NOT NULL DEFAULT TRUE,
 revision INT UNSIGNED NOT NULL DEFAULT 1,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
 CHECK(CHAR_LENGTH(TRIM(name)) BETWEEN 2 AND 100),
 CHECK(CHAR_LENGTH(description)<=300)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO enquiry_departments(id,name,description,sort_order) VALUES
 ('02300000-0000-4000-8000-000000000001','Package Delivery & Tracking Issue','Questions about an existing order, delivery or tracking.',10),
 ('02300000-0000-4000-8000-000000000002','Product Enquiry','Product ingredients, availability and usage questions.',20),
 ('02300000-0000-4000-8000-000000000003','Order Enquiry','Help placing or understanding an order.',30),
 ('02300000-0000-4000-8000-000000000004','Returns & Refunds','Returns, cancellations and refund questions.',40),
 ('02300000-0000-4000-8000-000000000005','Other','Anything else we can help with.',50);

CREATE TABLE contact_enquiries (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 department_id CHAR(36) CHARACTER SET ascii NULL,
 department_name VARCHAR(100) NOT NULL,
 customer_name VARCHAR(100) NOT NULL,
 email VARCHAR(254) NOT NULL,
 phone VARCHAR(30) NOT NULL,
 order_reference VARCHAR(80) NOT NULL DEFAULT '',
 message TEXT NOT NULL,
 attachment_filename VARCHAR(120) NULL,
 attachment_content_type VARCHAR(40) NULL,
 attachment_data MEDIUMBLOB NULL,
 notification_status ENUM('Sent','Failed','Not configured') NOT NULL DEFAULT 'Not configured',
 status ENUM('New','In Progress','Resolved','Closed') NOT NULL DEFAULT 'New',
 admin_note TEXT NOT NULL,
 revision INT UNSIGNED NOT NULL DEFAULT 1,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
 FOREIGN KEY(department_id) REFERENCES enquiry_departments(id) ON DELETE SET NULL,
 INDEX contact_enquiries_queue(status,created_at,id),
 INDEX contact_enquiries_email(email,created_at),
 CHECK(CHAR_LENGTH(TRIM(customer_name)) BETWEEN 1 AND 100),
 CHECK(CHAR_LENGTH(TRIM(email)) BETWEEN 3 AND 254),
 CHECK(CHAR_LENGTH(TRIM(phone)) BETWEEN 7 AND 30),
 CHECK(CHAR_LENGTH(TRIM(message)) BETWEEN 10 AND 5000),
 CHECK(attachment_data IS NULL OR OCTET_LENGTH(attachment_data)<=2097152),
 CHECK((attachment_data IS NULL AND attachment_filename IS NULL AND attachment_content_type IS NULL) OR (attachment_data IS NOT NULL AND attachment_filename IS NOT NULL AND attachment_content_type IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE contact_enquiry_events (
 id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
 enquiry_id CHAR(36) CHARACTER SET ascii NOT NULL,
 admin_id CHAR(36) CHARACTER SET ascii NOT NULL,
 previous_status ENUM('New','In Progress','Resolved','Closed') NOT NULL,
 next_status ENUM('New','In Progress','Resolved','Closed') NOT NULL,
 created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(enquiry_id) REFERENCES contact_enquiries(id) ON DELETE CASCADE,
 FOREIGN KEY(admin_id) REFERENCES admin(id) ON DELETE RESTRICT,
 INDEX contact_enquiry_events_history(enquiry_id,created_at,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
