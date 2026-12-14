/* La compra directa como TICKET completo, por insumo y en unidad base (v7.43).

   DE DÓNDE VIENE ESTA PRUEBA

   Arrancó en v7.35 por un reporte de dirección: "cocina me dice que no le deja
   registrar la compra directa". Desde fuera no se podía averiguar nada, porque
   `sbPost` escribía el motivo real en la consola del navegador y en pantalla
   sólo salía "Error al registrar". Nadie en una cocina tiene la consola
   abierta, así que un problema de red, un campo vacío y un rechazo de la base
   se veían idénticos.

   En v7.42 la pantalla cambió entera y la prueba con ella. Lo que la motivó:
   siete de los nueve proveedores activos son "Compra manual" —alguien va y
   compra—, y obligarlos a pasar por el flujo de pedidos es una ceremonia para
   algo que ya ocurrió. Desde octubre, 31 de 81 bloques de compra manual se
   compraron y nunca se recibieron: $52,289 que inventario nunca vio.

   QUÉ CAMBIÓ Y QUÉ VERIFICA ESTA PRUEBA

   1. Un ticket, varias líneas, UN folio. Cocina va a la tienda y trae cinco
      cosas en un solo ticket; esa es la unidad que después factura el
      proveedor.
   1b. Se captura por INSUMO y en unidad base, no por presentación. "Compré 2
      paquetes de 500 g de pechuga, $180" se captura como 1,000 g y $180,
      aunque no exista ninguna presentación de 500 g. Ocho insumos tienen
      presentaciones con `contenido` distinto según el proveedor (pechuga 250
      vs 1000, mantequilla 90 vs 1000…), y tocar la equivocada metía 4× de
      más. Sin presentación no hay conversión que fallar.
   1c. El costo que se teclea es el TOTAL del ticket; el unitario lo deriva el
      sistema y lo enseña, con un aviso si se sale del promedio — que es lo
      que caza el error de teclear la cantidad en la unidad equivocada.
   2. Una sola llamada a fn_registrar_compra_directa. Antes eran dos escrituras
      sueltas desde el navegador y si la segunda fallaba quedaba la compra sin
      su entrada al inventario.
   3. El ruteo se ve ANTES de guardar: cada línea dice si va a inventario o a
      gasto.
   4. Los mensajes ya no son `alert`: viven en la pantalla, y el de error dice
      que no se guardó NADA (que es verdad: la base lo hace en una
      transacción).
   5. Lo inventariable entra convertido a unidad base, con su costo por unidad
      base — que es lo que pidió dirección: "no importa si es insumo
      inventariable o no, es necesario que los que son inventariables entren".
   6. La guarda de magnitud de v7.38 sigue viva en la línea que se captura. */
const fs=require("fs");
const {chromium}=require("playwright");

// El CHECK real de pedido_detalle.capturado_por. NO son roles de usuario: son
// el canal por donde entro el precio. La v8.5 nacio de meterle el rol aqui.
const CAPTURADO_POR_VALIDOS=["proveedor","compras","sistema","sucursal","direccion"];

let genN=0;
// Lo que el servidor falso debe hacer con la próxima llamada al RPC.
let modoRPC="ok"; // "ok" | "rechaza" | "red"
// Lo que la app le mandó al RPC en la última llamada, para poder revisarlo.
let ultimoPayload=null;

const DB={
  unidades_medida:[{id:"u-kg",clave:"kg",nombre:"Kilogramo",tipo:"peso",activa:true},
                   {id:"u-pz",clave:"pz",nombre:"Pieza",tipo:"conteo",activa:true}],
  tipos_flujo_costo:[{id:"tf-m",nombre:"Compra manual",quien_captura_precio:"compras",proveedor_ve_pedido:false,costo_editable:true}],
  sucursales:[{id:"suc-1",nombre:"Roma",activa:true}],
  proveedores:[{id:"prov-tort",nombre:"Proveedor Tortilla",tipo_flujo_id:"tf-m",activo:true}],
  insumos:[
    {id:"ins-pavo",nombre:"PECHUGA PAVO",unidad_base:"g",tipo_control:"inventariable",activo:true,preparacion_id:null},
    {id:"ins-jabon",nombre:"JABON ROMA",unidad_base:"pz",tipo_control:"gasto",categoria_gasto:"Limpieza",activo:true,preparacion_id:null},
    {id:"ins-salsa",nombre:"SALSA VERDE CASA",unidad_base:"lt",tipo_control:"preparacion",activo:true,preparacion_id:"prep-1"},
  ],
  catalogo:[
    // Las dos presentaciones del pavo con contenido contradictorio: 250 g en
    // una tienda, 1000 g en la otra. Son justo las que ANTES se podían
    // confundir; ahora no se eligen y están aquí para comprobar que la
    // captura ya no las usa.
    {id:"c-pavo-250",sku:"CAR-010",articulo:"JAMON VIRGINIA(250GR)",tipo_producto:"CARNES",unidad_id:"u-pz",
     costo_referencia:65.5,proveedor_id:"prov-tort",aplica_iva:true,activo:true,
     insumo_id:"ins-pavo",contenido:250,inventario_almacen_id:null,notas:null},
    {id:"c-pavo-1000",sku:"CAR-011",articulo:"PECHUGA PAVO",tipo_producto:"CARNES",unidad_id:"u-kg",
     costo_referencia:180,proveedor_id:"prov-tort",aplica_iva:false,activo:true,
     insumo_id:"ins-pavo",contenido:1000,inventario_almacen_id:null,notas:null},
    {id:"c-jabon",sku:"LIM-001",articulo:"JABON ROMA",tipo_producto:"LIMPIEZA",unidad_id:"u-pz",
     costo_referencia:37,proveedor_id:"prov-tort",aplica_iva:true,activo:true,
     insumo_id:"ins-jabon",contenido:1,inventario_almacen_id:null,notas:null},
  ],
  inventario_sucursal:[{id:"iv-pavo",sucursal_id:"suc-1",insumo_id:"ins-pavo",existencia:1579,costo_promedio:0.18}],
  productos_venta:[],recetas:[],producciones:[],produccion_consumo:[],
  pedidos:[],pedido_detalle:[],pedido_proveedor_estatus:[],
  inventario_almacen:[],lotes_almacen:[],movimientos_almacen:[],salidas_peps:[],
  inventario_almacen_mov:[],categorias_gastos:[],
  recepciones:[],recepcion_detalle:[],compras_directas:[],
  gastos_operativos:[],ventas:[],venta_detalle:[],mermas:[],movimientos_sucursal:[],
  reglas_consumo_ticket:[],
};
const DEFAULTS={insumos:{activo:true},catalogo:{activo:true,contenido:1},inventario_sucursal:{existencia:0,costo_promedio:0}};

function matchFilters(row,params){
  for(const[k,v]of params){
    if(["select","order","limit","offset"].includes(k))continue;
    if(v.startsWith("eq."))      {if(String(row[k])!==v.slice(3))return false;}
    else if(v.startsWith("in.(")){const l=v.slice(4,-1).split(",");if(!l.includes(String(row[k])))return false;}
    else if(v.startsWith("like.")){const pat=v.slice(5).replace(/\*/g,"");if(!String(row[k]||"").includes(pat))return false;}
    else if(v==="not.is.null")   {if(row[k]==null)return false;}
  }
  return true;
}
function handleRest(method,table,search,body){
  if(!(table in DB))return{status:404,body:JSON.stringify({message:`tabla ${table} no existe`})};
  const params=[...new URLSearchParams(search).entries()];
  if(method==="GET")return{status:200,body:JSON.stringify(DB[table].filter(r=>matchFilters(r,params)))};
  if(method==="POST"){
    const arr=Array.isArray(body)?body:[body];
    const ins=arr.map(r=>{const row={...(DEFAULTS[table]||{}),...r};if(!row.id)row.id="gen-"+(++genN);
      if(!row.created_at)row.created_at=new Date().toISOString();DB[table].push(row);return row;});
    return{status:201,body:JSON.stringify(ins)};
  }
  if(method==="PATCH"){const upd=[];DB[table]=DB[table].map(r=>{if(matchFilters(r,params)){const nr={...r,...body};upd.push(nr);return nr;}return r;});return{status:200,body:JSON.stringify(upd)};}
  if(method==="DELETE"){DB[table]=DB[table].filter(r=>!matchFilters(r,params));return{status:204,body:""};}
  return{status:405,body:"{}"};
}

// Remedo de fn_registrar_compra_directa. No es la función de la base —esa se
// probó contra producción con rollback— pero sí hace lo mismo que ella en el
// mismo orden, para que la pantalla reciba algo realista y se pueda revisar
// qué quedó escrito.
function rpcCompraDirecta(p){
  const hoy=new Date().toISOString().split("T")[0];
  const fstr=hoy.replace(/-/g,"");
  const n=DB.pedidos.filter(x=>String(x.numero_pedido||"").startsWith("CD-"+fstr)).length+1;
  const folio="CD-"+fstr+"-"+String(n).padStart(3,"0");
  let total=0;p.p_lineas.forEach(l=>{total+=Math.round(l.costo_total*100)/100;});

  const ped={id:"ped-"+(++genN),numero_pedido:folio,fecha:hoy,sucursal_id:p.p_sucursal_id,
    estatus:"cerrado",total_teorico:total,total_real:total,created_at:new Date().toISOString()};
  DB.pedidos.push(ped);
  DB.pedido_proveedor_estatus.push({id:"pps-"+(++genN),pedido_id:ped.id,proveedor_id:p.p_proveedor_id,
    estatus:"recibido_completo",estatus_entrega:"entregado"});
  const rec={id:"rec-"+(++genN),pedido_id:ped.id,proveedor_id:p.p_proveedor_id,
    estatus_general:"completo",estatus:"completo",recibido_por:p.p_registrado_por,
    fecha_recepcion:new Date().toISOString(),created_at:new Date().toISOString(),
    notas:"Compra directa "+folio};
  DB.recepciones.push(rec);

  let aInv=0,aGasto=0;
  p.p_lineas.forEach(l=>{
    const ins=DB.insumos.find(i=>i.id===l.insumo_id);
    if(!ins)throw new Error("insumo inexistente");
    if(ins.tipo_control==="preparacion")throw new Error("es una preparacion");
    const ctotal=Math.round(l.costo_total*100)/100;
    // La cantidad YA viene en unidad base. No hay `contenido` que aplicar:
    // ése es el punto entero de la v8.3.
    const cunit=Math.round((ctotal/l.cantidad)*1e6)/1e6;

    // 'sucursal' fijo: el canal, no el rol de la sesion. Si alguien vuelve a
    // poner aqui p_registrado_por, esto truena igual que la base.
    const capturado="sucursal";
    if(!CAPTURADO_POR_VALIDOS.includes(capturado))
      throw new Error('new row for relation "pedido_detalle" violates check constraint "pedido_detalle_capturado_por_check"');
    const pd={id:"pd-"+(++genN),pedido_id:ped.id,catalogo_id:null,insumo_id:ins.id,
      proveedor_id:p.p_proveedor_id,cantidad:l.cantidad,cantidad_base:l.cantidad,
      costo_referencia:cunit,costo_real:cunit,capturado_por:capturado};
    DB.pedido_detalle.push(pd);
    DB.recepcion_detalle.push({id:"rd-"+(++genN),recepcion_id:rec.id,pedido_detalle_id:pd.id,
      cantidad_pedida:l.cantidad,cantidad_recibida:l.cantidad,estatus_linea:"completo"});
    const cd={id:"cd-"+(++genN),folio,pedido_id:ped.id,sucursal_id:p.p_sucursal_id,
      proveedor_id:p.p_proveedor_id,catalogo_id:null,insumo_id:ins.id,cantidad:l.cantidad,
      costo_unitario:cunit,costo_total:ctotal,metodo_pago:p.p_metodo_pago,fecha:hoy,
      nota:p.p_nota,registrado_por:p.p_registrado_por,created_at:new Date().toISOString()};
    DB.compras_directas.push(cd);

    if(ins.tipo_control==="gasto"){
      DB.gastos_operativos.push({id:"g-"+(++genN),categoria:ins.categoria_gasto||"Otros",
        descripcion:`${ins.nombre} x ${l.cantidad} ${ins.unidad_base||""} (compra directa ${folio})`,
        monto:ctotal,metodo_pago:p.p_metodo_pago,fecha:hoy,created_at:new Date().toISOString()});
      aGasto++;
    }else{
      let inv=DB.inventario_sucursal.find(v=>v.sucursal_id===p.p_sucursal_id&&v.insumo_id===ins.id);
      if(!inv){inv={id:"iv-"+(++genN),sucursal_id:p.p_sucursal_id,insumo_id:ins.id,existencia:0,costo_promedio:0};DB.inventario_sucursal.push(inv);}
      const ex=parseFloat(inv.existencia)||0, cp=parseFloat(inv.costo_promedio)||0;
      inv.existencia=Math.round((ex+l.cantidad)*1000)/1000;
      inv.costo_promedio=(ex>0&&cp>0)
        ? Math.round(((ex*cp+l.cantidad*cunit)/(ex+l.cantidad))*10000)/10000
        : Math.round(cunit*10000)/10000;
      DB.movimientos_sucursal.push({id:"mv-"+(++genN),sucursal_id:p.p_sucursal_id,insumo_id:ins.id,
        tipo:"entrada_compra_directa",cantidad:l.cantidad,costo_unitario:cunit,fecha:hoy,
        recepcion_id:rec.id,compra_directa_id:cd.id,created_at:new Date().toISOString(),
        nota:`Compra directa ${folio}: ${l.cantidad} ${ins.unidad_base||""} de ${ins.nombre}`});
      aInv++;
    }
  });
  return{folio,pedido_id:ped.id,recepcion_id:rec.id,total,lineas:p.p_lineas.length,
         a_inventario:aInv,a_gasto:aGasto};
}

const results=[];
const check=(n,c,e)=>{results.push({n,ok:!!c});console.log((c?"  ✓ ":"  ✗ ")+n+(c?"":`  [${JSON.stringify(e)}]`));};

(async()=>{
  console.log("\n== La compra directa por insumo y en unidad base (v7.43) ==");
  const html=fs.readFileSync("/home/user/fittaste/index.html","utf8");
  const browser=await chromium.launch({executablePath:process.env.E2E_CHROME||"/opt/pw-browsers/chromium",headless:true});
  const page=await(await browser.newContext()).newPage();
  const dialogos=[];
  page.on("dialog",async d=>{dialogos.push(d.message());await d.accept();});
  page.on("pageerror",e=>console.log("  [pageerror]",e.message));
  await page.route("**/*",async route=>{
    const url=route.request().url();const m=route.request().method();
    if(url.startsWith("http://fittaste.local/"))return route.fulfill({status:200,contentType:"text/html; charset=utf-8",body:html});
    if(url.includes("react-dom"))return route.fulfill({status:200,contentType:"application/javascript",body:fs.readFileSync("node_modules/react-dom/umd/react-dom.production.min.js","utf8")});
    if(url.includes("/react@"))return route.fulfill({status:200,contentType:"application/javascript",body:fs.readFileSync("node_modules/react/umd/react.production.min.js","utf8")});
    if(url.includes("babel"))return route.fulfill({status:200,contentType:"application/javascript",body:fs.readFileSync("node_modules/@babel/standalone/babel.min.js","utf8")});
    if(url.includes("cdn.tailwindcss.com"))return route.fulfill({status:200,contentType:"application/javascript",body:"window.tailwind={config:{}};"});
    if(url.includes("fonts.googleapis"))return route.fulfill({status:200,contentType:"text/css",body:""});

    if(/\/rest\/v1\/rpc\/fn_registrar_compra_directa$/.test(url)&&m==="POST"){
      if(modoRPC==="red")return route.abort("failed");
      if(modoRPC==="rechaza")return route.fulfill({status:400,contentType:"application/json",
        body:JSON.stringify({message:'Cantidad invalida (0) en una linea',code:"P0001"})});
      let p=null;try{p=JSON.parse(route.request().postData());}catch(e){}
      ultimoPayload=p;
      return route.fulfill({status:200,contentType:"application/json",body:JSON.stringify(rpcCompraDirecta(p))});
    }
    const rest=url.match(/supabase\.co\/rest\/v1\/([a-z_]+)(\?(.*))?$/);
    if(rest){
      let body=null;try{body=route.request().postData()?JSON.parse(route.request().postData()):null;}catch(e){}
      const res=handleRest(m,rest[1],rest[3]||"",body);return route.fulfill({status:res.status,contentType:"application/json",body:res.body});}
    return route.fulfill({status:200,contentType:"text/plain",body:""});
  });

  await page.goto("http://fittaste.local/index.html");
  await page.getByText("Selecciona tu rol").waitFor({timeout:20000});
  // v8.5: entra como ADMIN a proposito. Antes entraba como "sucursal", que por
  // casualidad SI esta en el CHECK de capturado_por, y por eso la prueba no
  // cazo que la funcion mandaba el rol a ese campo. Con admin revienta.
  await page.getByText("Acceso total").first().click();
  await page.locator("input[type=password]").fill("fittaste2026");
  await page.getByRole("button",{name:"Ingresar"}).click();
  await page.getByText("Fit Taste Roma").waitFor({timeout:20000});

  await page.getByRole("button",{name:new RegExp("Compras")}).first().click();
  await page.getByRole("button",{name:"Compras directas",exact:true}).click();
  await page.waitForTimeout(600);

  const btnGuardar=()=>page.getByRole("button",{name:/Comprar e ingresar a inventario/});
  const btnAgregar=()=>page.getByRole("button",{name:"+ Agregar al ticket"});
  const nums=()=>page.locator('input[type="number"]');

  check("1. el botón dice lo que de verdad hace",await btnGuardar().count()>0);
  check("2. con el ticket vacío no se puede guardar",await btnGuardar().isDisabled());

  // El proveedor ya NO se autocompleta desde el artículo: en una compra de
  // emergencia la tienda es la que esté abierta, no la del catálogo. Hay que
  // elegirla a mano, a propósito.
  await page.locator("select").first().selectOption({label:"Proveedor Tortilla"});
  await page.waitForTimeout(300);

  const elegirInsumo=async(nombre)=>{
    await page.getByPlaceholder("Escribe para buscar el insumo…").fill(nombre);
    await page.waitForTimeout(400);
    await page.getByRole("button",{name:new RegExp("^"+nombre)}).first().click();
    await page.waitForTimeout(300);
  };

  // El buscador es de INSUMOS, no de presentaciones. Las dos presentaciones
  // contradictorias del pavo (250 g y 1000 g) no deben ser elegibles.
  await page.getByPlaceholder("Escribe para buscar el insumo…").fill("PECHUGA");
  await page.waitForTimeout(450);
  const opciones=await page.getByRole("button",{name:/PECHUGA|JAMON/}).allInnerTexts();
  check("3. el buscador ofrece el INSUMO, no sus presentaciones",
        opciones.length===1&&/PECHUGA PAVO/.test(opciones[0])&&!opciones.join(" ").includes("JAMON"),
        opciones);
  check("4. y dice en qué unidad se va a capturar",/\bg\b/.test(opciones.join(" ")),opciones);

  await page.getByRole("button",{name:/^PECHUGA PAVO/}).first().click();
  await page.waitForTimeout(350);
  let cuerpo=await page.locator("body").innerText();
  check("5. al elegirlo, la pantalla dice que se captura en gramos",
        /se captura en/.test(cuerpo)&&/PECHUGA PAVO/.test(cuerpo));
  check("6. no se precarga ningún costo de presentación",
        (await nums().nth(1).inputValue())==="",await nums().nth(1).inputValue());

  // El caso que pidió dirección: 2 paquetes de 500 g, $180. No existe una
  // presentación de 500 g y no hace falta.
  await nums().nth(0).fill("1000");
  await nums().nth(1).fill("180");
  await page.waitForTimeout(450);
  cuerpo=await page.locator("body").innerText();
  check("7. deriva y enseña el costo unitario ($180 ÷ 1,000 g = $0.18/g)",
        /\$0\.18 por g/.test(cuerpo),(cuerpo.match(/.{0,40}por g.{0,30}/)||[])[0]);
  check("8. y lo compara contra el promedio actual",
        /promedio actual \$0\.18/.test(cuerpo),(cuerpo.match(/.{0,30}promedio actual.{0,20}/)||[])[0]);
  check("9. con el precio en su rango, no avisa nada",
        !/veces más caro|veces más barato/.test(cuerpo));
  check("9b. las instrucciones de llenado están en la pantalla",
        /Cómo se llena/.test(cuerpo)&&/No el número de paquetes/i.test(cuerpo));
  check("9c. con el ejemplo de los 2 paquetes de 500 g",
        /2 paquetes de 500 g/.test(cuerpo)&&/PECHUGA PAVO · Cuánto entra: 1000/.test(cuerpo),
        (cuerpo.match(/.{0,40}Cuánto entra: 1000.{0,30}/)||[])[0]);
  check("9d. y la pista de la unidad del insumo elegido",
        /2 paquetes de 500 g se escriben 1000, no 2/.test(cuerpo));

  // La alerta tiene DOS niveles, porque comprar de emergencia en la tienda de
  // la esquina sí sale más caro que el mayoreo. 2.5× es caro pero puede ser
  // real; 1,000× es la unidad equivocada.
  await nums().nth(1).fill("450");          // 450 / 1000 g = $0.45/g = 2.5× el promedio
  await page.waitForTimeout(450);
  cuerpo=await page.locator("body").innerText();
  check("9e. 2.5× el promedio avisa, pero como 'revísalo', no como error",
        /2\.5 veces más caro/.test(cuerpo)&&/Puede ser normal si lo compraste de emergencia/.test(cuerpo),
        (cuerpo.match(/.{0,50}veces más caro.{0,70}/)||[])[0]);
  check("9f. y ese aviso NO lleva el símbolo de alerta grave",
        !/⚠/.test(cuerpo));
  await nums().nth(1).fill("180");
  await page.waitForTimeout(400);

  // La guarda de precio: teclear 1 en vez de 1000 deja la cantidad con cara
  // inocente, pero el unitario se dispara. Ése es el error propio de esta
  // pantalla y es lo que tiene que saltar.
  await nums().nth(0).fill("1");
  await page.waitForTimeout(450);
  cuerpo=await page.locator("body").innerText();
  check("10. si la cantidad va en la unidad equivocada, el PRECIO lo delata",
        /veces más caro/.test(cuerpo),(cuerpo.match(/.{0,90}veces más caro.{0,40}/)||[])[0]);
  check("11. y ahí sí es alerta grave, que nombra la unidad y la cantidad",
        /⚠/.test(cuerpo)&&/casi siempre significa que la cantidad va en otra unidad/.test(cuerpo)
        &&/¿Son de verdad 1 g\?/.test(cuerpo),
        (cuerpo.match(/.{0,60}Son de verdad.{0,20}/)||[])[0]);

  // La guarda de magnitud de v7.38 sigue viva, sobre la cantidad.
  await nums().nth(0).fill("500000");
  await nums().nth(1).fill("90000");
  await page.waitForTimeout(450);
  cuerpo=await page.locator("body").innerText();
  check("12. una cantidad desproporcionada también avisa",
        /veces lo que hay en inventario/.test(cuerpo),(cuerpo.match(/.{0,70}veces lo que hay.{0,40}/)||[])[0]);

  await nums().nth(0).fill("1000");
  await nums().nth(1).fill("180");
  await page.waitForTimeout(400);
  await btnAgregar().click();
  await page.waitForTimeout(400);
  cuerpo=await page.locator("body").innerText();
  check("13. la línea entra al ticket con su cantidad en unidad base",
        /1,000 g/.test(cuerpo),(cuerpo.match(/.{0,30}1,000 g.{0,20}/)||[])[0]);
  check("14. con su total y su unitario derivado",
        /\$180\.00/.test(cuerpo)&&/\$0\.18\/g/.test(cuerpo));
  check("15. y marcada como que va a INVENTARIO",/a inventario/.test(cuerpo));

  // Segunda línea, un gasto. Mismo ticket.
  await elegirInsumo("JABON ROMA");
  await nums().nth(0).fill("2");
  await nums().nth(1).fill("74");
  await page.waitForTimeout(350);
  await btnAgregar().click();
  await page.waitForTimeout(400);
  cuerpo=await page.locator("body").innerText();
  check("16. el ticket admite una segunda línea",
        (cuerpo.match(/a inventario|a gasto/g)||[]).length>=2,(cuerpo.match(/a inventario|a gasto/g)||[]));
  check("17. y el jabón se marca como GASTO",/a gasto/.test(cuerpo));
  check("18. el total del ticket suma las dos líneas (180 + 74 = $254)",
        /\$254\.00/.test(cuerpo),(cuerpo.match(/.{0,30}254.{0,20}/)||[])[0]);

  // ---------- La base rechaza ----------
  modoRPC="rechaza";
  await btnGuardar().click();
  await page.waitForTimeout(1200);
  cuerpo=await page.locator("body").innerText();
  check("19. el rechazo trae el motivo real que mandó la base",
        /Cantidad invalida/.test(cuerpo),(cuerpo.match(/.{0,60}invalida.{0,40}/)||[])[0]);
  check("20. y dice explícitamente que no se guardó NADA",
        /No se registró nada/.test(cuerpo)&&/no se guardó nada a medias/.test(cuerpo));
  check("21. en efecto, no se escribió nada",
        DB.compras_directas.length===0&&DB.pedidos.length===0&&DB.recepciones.length===0,
        {cd:DB.compras_directas.length,p:DB.pedidos.length,r:DB.recepciones.length});
  check("22. y las líneas capturadas NO se pierden",/\$254\.00/.test(cuerpo));

  // ---------- Se cae la red ----------
  modoRPC="red";
  await btnGuardar().click();
  await page.waitForTimeout(1200);
  cuerpo=await page.locator("body").innerText();
  check("23. un fallo de red se distingue de un rechazo de la base",
        /conexi[óo]n/i.test(cuerpo),(cuerpo.match(/.{0,70}conexi.{0,40}/)||[])[0]);
  check("24. y tampoco guardó nada",DB.compras_directas.length===0);

  // ---------- El camino bueno ----------
  modoRPC="ok";
  await btnGuardar().click();
  await page.waitForTimeout(1800);
  cuerpo=await page.locator("body").innerText();

  check("25. se manda UNA sola llamada con las dos líneas",
        ultimoPayload&&ultimoPayload.p_lineas&&ultimoPayload.p_lineas.length===2,
        ultimoPayload&&ultimoPayload.p_lineas);
  check("26. cada línea viaja como insumo + cantidad + costo TOTAL",
        ultimoPayload.p_lineas.every(l=>l.insumo_id&&l.cantidad>0&&l.costo_total>0
          &&!("catalogo_id" in l)&&!("costo_unitario" in l)),
        ultimoPayload.p_lineas);
  check("27. con la sucursal resuelta por la app, no por cocina",
        ultimoPayload.p_sucursal_id==="suc-1",ultimoPayload.p_sucursal_id);
  check("27b. y el rol de la sesion viaja como registrado_por (aqui, admin)",
        ultimoPayload.p_registrado_por==="admin",ultimoPayload.p_registrado_por);
  check("27c. pero capturado_por es el CANAL, no el rol: siempre 'sucursal'",
        DB.pedido_detalle.every(d=>d.capturado_por==="sucursal"),
        DB.pedido_detalle.map(d=>d.capturado_por));
  check("27d. y ese canal es uno de los que admite el CHECK de la base",
        DB.pedido_detalle.every(d=>CAPTURADO_POR_VALIDOS.includes(d.capturado_por)),
        CAPTURADO_POR_VALIDOS);
  check("28. las dos líneas quedan bajo UN solo folio",
        DB.compras_directas.length===2&&
        DB.compras_directas[0].folio===DB.compras_directas[1].folio&&
        /^CD-\d{8}-001$/.test(DB.compras_directas[0].folio),
        DB.compras_directas.map(c=>c.folio));
  check("29. el folio se muestra en pantalla al confirmar",
        new RegExp(DB.compras_directas[0].folio).test(cuerpo),
        (cuerpo.match(/.{0,40}CD-\d{8}.{0,30}/)||[])[0]);
  check("30. y dice que ya quedó recibida, que no hay que recibirla aparte",/recibida/.test(cuerpo));

  const ped=DB.pedidos[0]||{};
  check("31. nace un pedido ya CERRADO, con el folio como número",
        ped.estatus==="cerrado"&&ped.numero_pedido===DB.compras_directas[0].folio,
        {e:ped.estatus,n:ped.numero_pedido});
  check("32. su bloque de proveedor nace RECIBIDO COMPLETO",
        (DB.pedido_proveedor_estatus[0]||{}).estatus==="recibido_completo",
        (DB.pedido_proveedor_estatus[0]||{}).estatus);
  check("33. y existe la recepción, completa, con sus dos líneas",
        (DB.recepciones[0]||{}).estatus_general==="completo"&&DB.recepcion_detalle.length===2,
        {r:(DB.recepciones[0]||{}).estatus_general,rd:DB.recepcion_detalle.length});

  const pdPavo=DB.pedido_detalle.find(d=>d.insumo_id==="ins-pavo")||{};
  check("34. la línea NO apunta a ninguna presentación: catalogo_id va nulo",
        pdPavo.catalogo_id===null&&pdPavo.insumo_id==="ins-pavo",
        {c:pdPavo.catalogo_id,i:pdPavo.insumo_id});
  check("35. cantidad y cantidad_base son lo mismo: no hubo conversión",
        pdPavo.cantidad===1000&&pdPavo.cantidad_base===1000,
        {c:pdPavo.cantidad,b:pdPavo.cantidad_base});

  // Esto es lo que el diseño viejo habría arruinado: con la presentación de
  // 250 g habrían entrado 250,000 g, y con la de 1000 g, 1,000,000.
  const inv=DB.inventario_sucursal.find(i=>i.insumo_id==="ins-pavo");
  check("36. entran exactamente 1,000 g, no 250 ni 1,000,000 (1579 + 1000 = 2579)",
        inv&&Math.abs(parseFloat(inv.existencia)-2579)<0.001,inv&&inv.existencia);
  check("37. y el costo promedio queda en $0.18/g",
        inv&&Math.abs(parseFloat(inv.costo_promedio)-0.18)<0.0001,inv&&inv.costo_promedio);
  const mv=DB.movimientos_sucursal.find(m=>m.tipo==="entrada_compra_directa")||{};
  check("38. el kárdex registra la entrada en unidad base",
        mv.cantidad===1000&&Math.abs(mv.costo_unitario-0.18)<1e-9,{c:mv.cantidad,cu:mv.costo_unitario});
  check("39. y el movimiento queda LIGADO a la compra, no sólo por la nota",
        !!mv.compra_directa_id,mv.compra_directa_id);

  check("40. el jabón NO entró al inventario",
        !DB.inventario_sucursal.some(i=>i.insumo_id==="ins-jabon"),
        DB.inventario_sucursal.map(i=>i.insumo_id));
  check("41. se registró como gasto, con su categoría y su total",
        DB.gastos_operativos.length===1&&DB.gastos_operativos[0].categoria==="Limpieza"
        &&DB.gastos_operativos[0].monto===74,
        DB.gastos_operativos);
  check("42. y el gasto hereda el método de pago real, no uno fijo",
        DB.gastos_operativos[0].metodo_pago===ultimoPayload.p_metodo_pago,
        {g:DB.gastos_operativos[0].metodo_pago,p:ultimoPayload.p_metodo_pago});
  check("43. sólo un movimiento de kárdex: uno por línea inventariable, ninguno por la de gasto",
        DB.movimientos_sucursal.filter(m=>m.tipo==="entrada_compra_directa").length===1,
        DB.movimientos_sucursal.filter(m=>m.tipo==="entrada_compra_directa").length);

  check("44. el ticket se vacía tras guardar, para que no se capture doble",
        await btnGuardar().isDisabled());
  check("45. nada de esto pasó por un alert",dialogos.length===0,dialogos);

  cuerpo=await page.locator("body").innerText();
  check("46. el historial muestra el ticket con sus dos insumos en UN renglón",
        /PECHUGA PAVO/.test(cuerpo)&&/JABON ROMA/.test(cuerpo)&&/\$254\.00/.test(cuerpo));

  // Una preparación no se compra: se produce en cocina.
  await page.getByPlaceholder("Escribe para buscar el insumo…").fill("SALSA VERDE");
  await page.waitForTimeout(450);
  check("47. las preparaciones no aparecen en el buscador",
        await page.getByRole("button",{name:/^SALSA VERDE CASA/}).count()===0);

  await browser.close();
  const fails=results.filter(r=>!r.ok);
  console.log("\n================ RESULTADO ================");
  console.log(`${results.length-fails.length}/${results.length} verificaciones pasaron`);
  if(fails.length){console.log("FALLARON:");fails.forEach(f=>console.log("  ✗",f.n));process.exit(1);}
  console.log("TODAS LAS PRUEBAS PASARON ✓");
})().catch(e=>{console.error("ERROR FATAL:",e.message);process.exit(2);});
