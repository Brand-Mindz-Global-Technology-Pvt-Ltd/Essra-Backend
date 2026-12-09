// Provisional comparable-product data requested for the initial catalogue.
// This is not an ESSRA nutrition declaration. Never overwrite existing nutrition.
import mysql from 'mysql2/promise';
import { loadConfig } from '../src/config.js';
import { dbOptions } from '../src/db.js';
import { knowledgeInput } from '../src/routes/product.routes.js';

const references = [
  { id: 'samba-rava', comparable: 'Kitchin Samba Wheat', source: 'https://kitchin.in/product/samba-wheat/', rows: [['Energy','340 kcal'],['Fat','1.00 g'],['Carbohydrate','72.0 g'],['Dietary Fibre','10.50 g'],['Protein','12.50 g']] },
  { id: 'murukku-mix', comparable: 'Aachi Murukku Mix (dry mix), retailer listing', source: 'https://www.bol.com/nl/nl/p/aachi-murukku-mix-koop-1-krijg-1-gratis-200-g/9300000148874277/', rows: [['Energy','1432.88 kJ / 342.47 kcal'],['Fat (of which saturates: 0.18 g)','0.88 g'],['Carbohydrate (of which sugars: 0.13 g)','73.11 g'],['Dietary Fibre','0 g'],['Protein','10.53 g'],['Salt','1.09 g']] },
  { id: 'rice-flour', comparable: 'generic raw white rice flour, Organic Mandya reference', source: 'https://www.organicmandya.com/know-your-food/staples/rice-flour/', rows: [['Energy','366 kcal'],['Fat','0.5 g'],['Carbohydrate','80.0 g'],['Dietary Fibre','2.4 g'],['Protein','6.8 g'],['Sodium','5 mg']] },
  { id: 'idiyappam-flour', comparable: 'Double Horse Easy Idiyappam Powder (dry flour), BigBasket listing', source: 'https://bbnow.bigbasket.com/pd/40203700/double-horse-easy-idiyappam-powder-500-g-pouch/', rows: [['Energy','380 kcal'],['Fat (of which saturates: 0 g)','0 g'],['Carbohydrate (of which sugars: 0 g)','89 g'],['Dietary Fibre','2 g'],['Protein','6 g'],['Sodium','0 mg']] },
];
const connection = await mysql.createConnection(dbOptions(loadConfig()));
try {
  await connection.beginTransaction();
  for (const item of references) {
    const [rows] = await connection.execute('SELECT knowledge FROM products WHERE id=? FOR UPDATE', [item.id]);
    if (!rows.length) { console.log(`Missing product: ${item.id}`); continue; }
    const existing = typeof rows[0].knowledge === 'string' ? JSON.parse(rows[0].knowledge) : rows[0].knowledge || {};
    if (existing.nutrition?.length) { console.log(`Preserved existing nutrition: ${item.id}`); continue; }
    const knowledge = knowledgeInput.parse({ ...existing, nutritionBasis: 'Per 100g', nutrition: item.rows.map(([label,value]) => ({ label,value })), nutritionSource: item.source, nutritionNote: `Provisional reference values from ${item.comparable}. These are not verified ESSRA product values. Actual nutrition may differ. Replace with the confirmed ESSRA pack label when available.` });
    await connection.execute('UPDATE products SET knowledge=? WHERE id=?', [JSON.stringify(knowledge), item.id]);
    console.log(`Added provisional nutrition: ${item.id}`);
  }
  await connection.commit();
} catch (error) {
  await connection.rollback();
  throw error;
} finally {
  await connection.end();
}
