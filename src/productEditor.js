export const productEditorSections = [
 {id:'overview',label:'Product details: title, description & prices',description:'These values appear beside the main gallery. Prices also appear on the home and shop cards.'},
 {id:'media',label:'Product details: photos',description:'The card image appears on home/shop cards. Gallery photos create the large image and thumbnail carousel on the details page.'},
 {id:'packages',label:'Product details: package options',description:'The pack weight becomes a package-size button. Products sharing a family become selectable pack options, each with its own price.'},
 {id:'badges',label:'Product details: preparation & recipe badges',description:'These are the two maroon cards below the purchase buttons. Leave minutes or recipe text blank to hide the corresponding card.'},
 {id:'delivery',label:'Product details: delivery messages',description:'These messages appear with the truck and parcel icons above the maroon cards. Blank messages are hidden.'},
 {id:'knowledge',label:'Product details: All You Need to Know',description:'Manage the four tabs below the product gallery. Enter verified pack information only. Ingredient photos appear as circles; declaration, source and allergens appear in the side panel.'},
 {id:'settings',label:'Catalogue settings',description:'Control the product URL, category, availability and display order.'},
];
export function productEditorFields(categories){
 const text=(name,label,section,extra={})=>({name,label,section,type:'text',...extra});
 return [
  text('name','Product title','overview',{required:true,hint:'Shown as the main heading, for example Ragi Mix.'}),
  {name:'description',label:'Product description',section:'overview',type:'textarea',hint:'Shown below the customer-rating area beside the gallery.'},
  {name:'price',label:'Selling price / MRP (INR)',section:'overview',type:'number',required:true,hint:'Shown after MRP:, for example \u20b9119.'},
  {name:'originalPrice',label:'Original price (optional)',section:'overview',type:'number',hint:'Shown crossed out only when it is higher than the selling price.'},
  text('priceNote','Price / tax note (optional)','overview',{placeholder:'Inc. of all taxes',hint:'Shown in small text beside the price. Enter only a statement that applies to this product.'}),
  {name:'image',label:'Home & shop card image',section:'media',type:'image',required:true},
  {name:'gallery',label:'Details-page gallery (up to 6 photos)',section:'media',type:'gallery'},
  text('weight','Package size','packages',{required:true,placeholder:'400g',hint:'Shown on the package-size button and product cards.'}),
  text('family','Package family','packages',{placeholder:'ragi-mix',hint:'Use the same family for 200g and 400g products. Use a unique slug for each pack.'}),
  text('preparationLabel','Preparation card heading','badges',{defaultValue:'Preparation Time',placeholder:'Preparation Time',hint:'The heading on the first maroon card. Required when preparation minutes are entered.'}),
  {name:'preparationMinutes',label:'Approximate preparation time (minutes)',section:'badges',type:'number',placeholder:'10',hint:'Entering 10 displays Approx. 10 mins. Leave blank to hide the preparation card.'},
  text('recipeLabel','Recipe card text (optional)','badges',{placeholder:'One Pot Recipe',hint:'Shown beside the cooking-pot icon on the second maroon card. Leave blank to hide it.'}),
  text('deliveryText','Delivery estimate (optional)','delivery',{placeholder:'Estimated delivery: 2-3 working days across Germany',hint:'Shown beside the truck icon.'}),
  text('shippingText','Shipping message (optional)','delivery',{placeholder:'Free shipping on orders over \u20ac49',hint:'Shown beside the parcel icon. Enter the offer that applies to this product; blank hides the line.'}),
  {name:'knowledge',label:'Ingredients, nutrition, preparation & product information',section:'knowledge',type:'productKnowledge'},
  text('slug','Product URL slug','settings',{required:true,hint:'Used in /products/your-slug.'}),
  {name:'categoryId',label:'Category (optional)',section:'settings',type:'select',options:categories.map(c=>({value:c.id,label:c.name}))},
  ...[['status','Visibility',['Active','Inactive']],['availability','Availability',['In Stock','Out of Stock']],['tone','Home card colour',['sage','peach','sand','rose']]].map(([name,label,options])=>({name,label,section:'settings',type:'select',required:true,defaultValue:options[0],options:options.map(value=>({value,label:value}))})),
  {name:'sortOrder',label:'Display order',section:'settings',type:'number',defaultValue:0},
  {name:'bestSeller',label:'Best Sellers',type:'checkbox'},
  {name:'customerFavorite',label:'Customer Favorites',type:'checkbox'},
  {name:'newArrival',label:'New Arrivals',type:'checkbox'},
 ];
}
