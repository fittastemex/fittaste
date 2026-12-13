/* La compra directa como TICKET completo (v7.42).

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
    {id:"ins-nopal",nombre:"TORTILLA DE NOPAL GRANDE",unidad_base:"pz",tipo_control:"inventariable",activo:true,preparacion_id:null},
    {id:"ins-jabon",nombre:"JABON ROMA",unidad_base:"g",tipo_control:"gasto",categoria_gasto:"Limpieza",activo:true,preparacion_id:null},
  ],
  catalogo:[
    {id:"c-nopal",sku:"ABA-016",articulo:"TORTILLA DE NOPAL",tipo_producto:"ABARROTES",unidad_id:"u-kg",
     costo_referencia:53,proveedor_id:"prov-tort",aplica_iva:false,activo:true,
     insumo_id:"ins-nopal",contenido:7.7,inventario_almacen_id:null,notas:null},
    {id:"c-jabon",sku:"LIM-001",articulo:"JABON ROMA",tipo_producto:"LIMPIEZA",unidad_id:"u-pz",
     costo_referencia:74,proveedor_id:"prov-tort",aplica_iva:true,activo:true,
     insumo_id:"ins-jabon",contenido:1000,inventario_almacen_id:null,notas:null},
  ],
  inventario_sucursal:[{id:"iv-nopal",sucursal_id:"suc-1",insumo_id:"ins-nopal",existencia:100,costo_promedio:6.88}],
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
  let total=0;p.p_lineas.forEach(l=>{total+=Math.round(l.cantidad*l.costo_unitario*100)/100;});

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
    const cat=DB.catalogo.find(c=>c.id===l.catalogo_id);
    const ins=DB.insumos.find(i=>i.id===cat.insumo_id);
    const contenido=parseFloat(cat.contenido)||1;
    const pd={id:"pd-"+(++genN),pedido_id:ped.id,catalogo_id:cat.id,proveedor_id:p.p_proveedor_id,
      cantidad:l.cantidad,cantidad_base:l.cantidad*contenido,
      costo_referencia:l.costo_unitario,costo_real:l.costo_unitario};
    DB.pedido_detalle.push(pd);
    DB.recepcion_detalle.push({id:"rd-"+(++genN),recepcion_id:rec.id,pedido_detalle_id:pd.id,
      cantidad_pedida:l.cantidad,cantidad_recibida:l.cantidad,estatus_linea:"completo"});
    const cd={id:"cd-"+(++genN),folio,pedido_id:ped.id,sucursal_id:p.p_sucursal_id,
      proveedor_id:p.p_proveedor_id,catalogo_id:cat.id,cantidad:l.cantidad,
      costo_unitario:l.costo_unitario,costo_total:Math.round(l.cantidad*l.costo_unitario*100)/100,
      metodo_pago:p.p_metodo_pago,fecha:hoy,nota:p.p_nota,registrado_por:p.p_registrado_por,
      created_at:new Date().toISOString()};
    DB.compras_directas.push(cd);

    if(ins.tipo_control==="gasto"){
      DB.gastos_operativos.push({id:"g-"+(++genN),categoria:ins.categoria_gasto||"Otros",
        descripcion:`${cat.articulo} x ${l.cantidad} (compra directa ${folio})`,
        monto:Math.round(l.cantidad*l.costo_unitario*100)/100,
        metodo_pago:p.p_metodo_pago,fecha:hoy,created_at:new Date().toISOString()});
      aGasto++;
    }else{
      const cantBase=l.cantidad*contenido, costoBase=l.costo_unitario/contenido;
      let inv=DB.inventario_sucursal.find(v=>v.sucursal_id===p.p_sucursal_id&&v.insumo_id===ins.id);
      if(!inv){inv={id:"iv-"+(++genN),sucursal_id:p.p_sucursal_id,insumo_id:ins.id,existencia:0,costo_promedio:0};DB.inventario_sucursal.push(inv);}
      const ex=parseFloat(inv.existencia)||0, cp=parseFloat(inv.costo_promedio)||0;
      inv.existencia=Math.round((ex+cantBase)*1000)/1000;
      inv.costo_promedio=(ex>0&&cp>0)
        ? Math.round(((ex*cp+cantBase*costoBase)/(ex+cantBase))*10000)/10000
        : Math.round(costoBase*10000)/10000;
      DB.movimientos_sucursal.push({id:"mv-"+(++genN),sucursal_id:p.p_sucursal_id,insumo_id:ins.id,
        tipo:"entrada_compra_directa",cantidad:cantBase,costo_unitario:costoBase,fecha:hoy,
        recepcion_id:rec.id,compra_directa_id:cd.id,created_at:new Date().toISOString(),
        nota:`Compra directa ${folio}: ${l.cantidad} x ${cat.articulo}`});
      aInv++;
    }
  });
  return{folio,pedido_id:ped.id,recepcion_id:rec.id,total,lineas:p.p_lineas.length,
         a_inventario:aInv,a_gasto:aGasto};
}

const results=[];
const check=(n,c,e)=>{results.push({n,ok:!!c});console.log((c?"  ✓ ":"  ✗ ")+n+(c?"":`  [${JSON.stringify(e)}]`));};

(async()=>{
  console.log("\n== La compra directa como ticket completo (v7.42) ==");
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
  await page.getByText("Crea pedidos").first().click();
  await page.locator("input[type=password]").fill("roma2026");
  await page.getByRole("button",{name:"Ingresar"}).click();
  await page.getByText("Fit Taste Roma").waitFor({timeout:20000});

  await page.getByRole("button",{name:new RegExp("Compras")}).first().click();
  await page.getByRole("button",{name:"Compras directas",exact:true}).click();
  await page.waitForTimeout(600);

  const btnGuardar=()=>page.getByRole("button",{name:/Comprar e ingresar a inventario/});
  const btnAgregar=()=>page.getByRole("button",{name:"+ Agregar artículo al ticket"});

  check("1. el botón dice lo que de verdad hace",await btnGuardar().count()>0);
  check("2. con el ticket vacío no se puede guardar",await btnGuardar().isDisabled());

  // Agregar una línea al ticket: artículo, cantidad, costo.
  const agregarLinea=async(nombre,cant,costo)=>{
    await page.getByPlaceholder("Escribe para buscar el artículo…").fill(nombre);
    await page.waitForTimeout(400);
    await page.getByRole("button",{name:new RegExp("^"+nombre)}).first().click();
    await page.waitForTimeout(300);
    const nums=page.locator('input[type="number"]');
    await nums.nth(0).fill(String(cant));
    if(costo!==undefined)await nums.nth(1).fill(String(costo));
    await page.waitForTimeout(250);
    await btnAgregar().click();
    await page.waitForTimeout(350);
  };

  await page.getByPlaceholder("Escribe para buscar el artículo…").fill("TORTILLA DE NOPAL");
  await page.waitForTimeout(400);
  await page.getByRole("button",{name:/^TORTILLA DE NOPAL/}).first().click();
  await page.waitForTimeout(300);
  check("3. al elegir el artículo se precarga el costo del catálogo ($53)",
        (await page.locator('input[type="number"]').nth(1).inputValue())==="53",
        await page.locator('input[type="number"]').nth(1).inputValue());

  // ---- La guarda de magnitud de v7.38, antes de agregar nada ----
  await page.locator('input[type="number"]').nth(0).fill("13000");
  await page.waitForTimeout(500);
  let cuerpo=await page.locator("body").innerText();
  check("4. una cantidad mil veces mayor avisa, en unidad base",
        /veces lo que hay en inventario/.test(cuerpo),(cuerpo.match(/.{0,70}veces lo que hay.{0,40}/)||[])[0]);
  check("5. y dice cuánto ENTRARÍA de verdad, no lo tecleado",
        /Entrar[íi]an 100,100 pz/.test(cuerpo),(cuerpo.match(/.{0,50}Entrar.{0,40}/)||[])[0]);
  await page.locator('input[type="number"]').nth(0).fill("13");
  await page.waitForTimeout(400);
  check("6. la cantidad normal no dispara nada",
        !/veces lo que hay en inventario/.test(await page.locator("body").innerText()));

  await btnAgregar().click();
  await page.waitForTimeout(400);
  cuerpo=await page.locator("body").innerText();
  check("7. la línea agregada se ve en el ticket con su subtotal (13 × $53 = $689)",
        /\$689\.00/.test(cuerpo),(cuerpo.match(/.{0,40}689.{0,20}/)||[])[0]);
  check("8. y marcada como que va a INVENTARIO",/a inventario/.test(cuerpo));

  // Segunda línea, esta vez un artículo de gasto. El mismo ticket.
  await agregarLinea("JABON ROMA",2,74);
  cuerpo=await page.locator("body").innerText();
  check("9. el ticket admite una segunda línea",
        (cuerpo.match(/a inventario|a gasto/g)||[]).length>=2,
        (cuerpo.match(/a inventario|a gasto/g)||[]));
  check("10. y el jabón se marca como GASTO, no como inventario",/a gasto/.test(cuerpo));
  check("11. el total del ticket suma las dos líneas (689 + 148 = $837)",
        /\$837\.00/.test(cuerpo),(cuerpo.match(/.{0,30}837.{0,20}/)||[])[0]);

  // ---------- La base rechaza ----------
  modoRPC="rechaza";
  await btnGuardar().click();
  await page.waitForTimeout(1200);
  cuerpo=await page.locator("body").innerText();
  check("12. el rechazo trae el motivo real que mandó la base",
        /Cantidad invalida/.test(cuerpo),(cuerpo.match(/.{0,60}invalida.{0,40}/)||[])[0]);
  check("13. y dice explícitamente que no se guardó NADA",
        /No se registró nada/.test(cuerpo)&&/no se guardó nada a medias/.test(cuerpo));
  check("14. en efecto, no se escribió nada",
        DB.compras_directas.length===0&&DB.pedidos.length===0&&DB.recepciones.length===0,
        {cd:DB.compras_directas.length,p:DB.pedidos.length,r:DB.recepciones.length});
  check("15. y las líneas capturadas NO se pierden",
        /\$837\.00/.test(cuerpo));

  // ---------- Se cae la red ----------
  modoRPC="red";
  await btnGuardar().click();
  await page.waitForTimeout(1200);
  cuerpo=await page.locator("body").innerText();
  check("16. un fallo de red se distingue de un rechazo de la base",
        /conexi[óo]n/i.test(cuerpo),(cuerpo.match(/.{0,70}conexi.{0,40}/)||[])[0]);
  check("17. y tampoco guardó nada",DB.compras_directas.length===0);

  // ---------- El camino bueno ----------
  modoRPC="ok";
  await btnGuardar().click();
  await page.waitForTimeout(1800);
  cuerpo=await page.locator("body").innerText();

  check("18. se manda UNA sola llamada con las dos líneas",
        ultimoPayload&&ultimoPayload.p_lineas&&ultimoPayload.p_lineas.length===2,
        ultimoPayload&&ultimoPayload.p_lineas);
  check("19. con la sucursal resuelta por la app, no por cocina",
        ultimoPayload&&ultimoPayload.p_sucursal_id==="suc-1",ultimoPayload&&ultimoPayload.p_sucursal_id);
  check("20. las dos líneas quedan bajo UN solo folio",
        DB.compras_directas.length===2&&
        DB.compras_directas[0].folio===DB.compras_directas[1].folio&&
        /^CD-\d{8}-001$/.test(DB.compras_directas[0].folio),
        DB.compras_directas.map(c=>c.folio));
  check("21. el folio se muestra en pantalla al confirmar",
        new RegExp(DB.compras_directas[0].folio).test(cuerpo),
        (cuerpo.match(/.{0,40}CD-\d{8}.{0,30}/)||[])[0]);
  check("22. y dice que ya quedó recibida, que no hay que recibirla aparte",
        /recibida/.test(cuerpo));

  const ped=DB.pedidos[0]||{};
  check("23. nace un pedido ya CERRADO, con el folio como número",
        ped.estatus==="cerrado"&&ped.numero_pedido===DB.compras_directas[0].folio,
        {e:ped.estatus,n:ped.numero_pedido});
  check("24. su bloque de proveedor nace RECIBIDO COMPLETO",
        (DB.pedido_proveedor_estatus[0]||{}).estatus==="recibido_completo",
        (DB.pedido_proveedor_estatus[0]||{}).estatus);
  check("25. y existe la recepción, completa, con sus dos líneas",
        (DB.recepciones[0]||{}).estatus_general==="completo"&&DB.recepcion_detalle.length===2,
        {r:(DB.recepciones[0]||{}).estatus_general,rd:DB.recepcion_detalle.length});

  // 13 kg × contenido 7.7 = 100.1 piezas, a 53/7.7 = $6.883 por pieza.
  const inv=DB.inventario_sucursal.find(i=>i.insumo_id==="ins-nopal");
  check("26. lo inventariable entra convertido a unidad base (100 + 13 × 7.7 = 200.1 pz)",
        inv&&Math.abs(parseFloat(inv.existencia)-200.1)<0.05,inv&&inv.existencia);
  check("27. con el costo por pieza, no por kilo ($53 / 7.7 = $6.88)",
        inv&&Math.abs(parseFloat(inv.costo_promedio)-6.8831)<0.01,inv&&inv.costo_promedio);
  check("28. el kárdex registra la entrada",
        DB.movimientos_sucursal.some(m=>m.tipo==="entrada_compra_directa"),
        DB.movimientos_sucursal.map(m=>m.tipo));
  check("29. y el movimiento queda LIGADO a la compra, no sólo por la nota",
        DB.movimientos_sucursal.every(m=>m.tipo!=="entrada_compra_directa"||!!m.compra_directa_id),
        DB.movimientos_sucursal.map(m=>m.compra_directa_id));

  check("30. el jabón NO entró al inventario",
        !DB.inventario_sucursal.some(i=>i.insumo_id==="ins-jabon"),
        DB.inventario_sucursal.map(i=>i.insumo_id));
  check("31. se registró como gasto, con su categoría",
        DB.gastos_operativos.length===1&&DB.gastos_operativos[0].categoria==="Limpieza",
        DB.gastos_operativos.map(g=>g.categoria));
  check("32. y el gasto hereda el método de pago real, no uno fijo",
        DB.gastos_operativos[0].metodo_pago===ultimoPayload.p_metodo_pago,
        {g:DB.gastos_operativos[0].metodo_pago,p:ultimoPayload.p_metodo_pago});
  check("33. sólo un movimiento de kárdex: uno por línea inventariable, ninguno por la de gasto",
        DB.movimientos_sucursal.filter(m=>m.tipo==="entrada_compra_directa").length===1,
        DB.movimientos_sucursal.filter(m=>m.tipo==="entrada_compra_directa").length);

  check("34. el ticket se vacía tras guardar, para que no se capture doble",
        await btnGuardar().isDisabled());
  check("35. nada de esto pasó por un alert",dialogos.length===0,dialogos);

  // El historial de abajo agrupa por folio: un renglón por ticket, no dos.
  cuerpo=await page.locator("body").innerText();
  check("36. el historial muestra el ticket con sus dos artículos en UN renglón",
        /TORTILLA DE NOPAL/.test(cuerpo)&&/JABON ROMA/.test(cuerpo)&&/\$837\.00/.test(cuerpo));

  await browser.close();
  const fails=results.filter(r=>!r.ok);
  console.log("\n================ RESULTADO ================");
  console.log(`${results.length-fails.length}/${results.length} verificaciones pasaron`);
  if(fails.length){console.log("FALLARON:");fails.forEach(f=>console.log("  ✗",f.n));process.exit(1);}
  console.log("TODAS LAS PRUEBAS PASARON ✓");
})().catch(e=>{console.error("ERROR FATAL:",e.message);process.exit(2);});
