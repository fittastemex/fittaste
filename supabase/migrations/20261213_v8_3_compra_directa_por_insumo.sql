-- v8.3 — La compra directa se captura por INSUMO y en unidad base, no por
-- presentación del catálogo.
--
-- EL PROBLEMA QUE CIERRA
--
-- Ocho insumos tienen presentaciones de proveedores distintos y con
-- `contenido` distinto:
--
--   PECHUGA PAVO        JAMON VIRGINIA 250GR (SUMESA)   vs  PECHUGA PAVO 1000 (Juan Carlos)
--   MANTEQUILLA SIN SAL GLORIA 90GR (SUMESA)            vs  MANTEQUILLA SIN SAL (Juan Carlos)
--   LECHE DESLACTOSADA  1LT (SUMESA)                    vs  1000 ml (Juan Carlos)
--   CLARAS DE HUEVO     1LT (SUMESA)                    vs  GALÓN 3.8 KG (Juan Carlos)
--
-- …más YOGURT GRIEGO, JABON ROMA, PAPA CAMOTE y PAPEL DE MANOS.
--
-- En una compra de emergencia se va a la tienda que esté abierta, no a la del
-- catálogo. Si cocina compra 1 kg de pechuga en SUMESA pero toca la
-- presentación de Juan Carlos, el `contenido` convierte mal y entran 1,000 g
-- en vez de 250: 4× de más. Es el mismo mecanismo que generó el inventario
-- fantasma de octubre.
--
-- Avisar del desajuste sería un parche que alguien tiene que leer. Esto lo
-- hace imposible: si no se elige presentación, no hay conversión que fallar.
--
-- CÓMO QUEDA
--
-- Cocina captura lo que de verdad sabe al volver de la tienda:
--
--   proveedor · insumo · cuánto entra (en su unidad base) · cuánto costó en total
--
-- "Compré 2 paquetes de 500 g de pechuga de pavo, $180" se captura como
-- PECHUGA PAVO, 1,000 g, $180 — sin que exista ni tenga que existir una
-- presentación de 500 g. El costo unitario lo deriva el sistema ($0.18/g);
-- pedirle a cocina que divida es pedirle que se equivoque.
--
-- POR QUÉ NO UNA PRESENTACIÓN "A GRANEL" POR INSUMO
--
-- Era el camino que no tocaba nada: una fila de catálogo por insumo con
-- contenido = 1. Se descartó al medirlo: catalogo.unidad_id es NOT NULL y no
-- existen las unidades `g` ni `ml` (sólo kg, lt, pz, gal, lata, paq, mj, dm,
-- ct); catalogo.proveedor_id también es NOT NULL y el proveedor de una compra
-- de emergencia cambia cada vez. Serían 194 filas con proveedor inventado,
-- dos unidades nuevas y un filtro que mantener en varias pantallas. Tres
-- parches seguidos son la señal de que la forma está mal.
--
-- Una línea de pedido normal apunta a una presentación. Una de compra directa
-- apunta al insumo. El CHECK obliga a que sea exactamente una de las dos.

-- ---------------------------------------------------------------------------
-- 1. La línea puede nacer de una presentación O de un insumo
-- ---------------------------------------------------------------------------
-- Las 3,314 filas de pedido_detalle y las 61 de compras_directas tienen
-- catalogo_id, así que todas cumplen el CHECK desde el primer momento.

alter table pedido_detalle alter column catalogo_id drop not null;
alter table pedido_detalle add column if not exists insumo_id uuid references insumos(id);
alter table pedido_detalle drop constraint if exists pedido_detalle_origen_chk;
alter table pedido_detalle add constraint pedido_detalle_origen_chk
  check (num_nonnulls(catalogo_id, insumo_id) = 1);
create index if not exists pedido_detalle_insumo_idx on pedido_detalle(insumo_id);

alter table compras_directas alter column catalogo_id drop not null;
alter table compras_directas add column if not exists insumo_id uuid references insumos(id);
alter table compras_directas drop constraint if exists compras_directas_origen_chk;
alter table compras_directas add constraint compras_directas_origen_chk
  check (num_nonnulls(catalogo_id, insumo_id) = 1);
create index if not exists compras_directas_insumo_idx on compras_directas(insumo_id);

-- ---------------------------------------------------------------------------
-- 2. El RPC, ahora por insumo y unidad base
-- ---------------------------------------------------------------------------
--
-- p_lineas: [{"insumo_id": uuid, "cantidad": num, "costo_total": num}, ...]
--   cantidad   — YA en la unidad base del insumo (g, ml, pz…). No se convierte.
--   costo_total— lo que dice el ticket por esa línea. El unitario se deriva.
--
-- Devuelve {folio, pedido_id, recepcion_id, total, lineas, a_inventario, a_gasto}.

create or replace function fn_registrar_compra_directa(
  p_proveedor_id   uuid,
  p_sucursal_id    uuid,
  p_metodo_pago    text,
  p_lineas         jsonb,
  p_nota           text default null,
  p_registrado_por text default 'sucursal',
  p_fecha          date default current_date
) returns jsonb
language plpgsql
as $fn$
declare
  v_folio text; v_pedido_id uuid; v_recepcion uuid;
  v_total numeric := 0; v_n int := 0; v_n_inv int := 0; v_n_gasto int := 0;
  v_intento int := 0; v_item jsonb; v_ins record; v_pd_id uuid; v_cd_id uuid;
  v_cant numeric; v_ctotal numeric; v_cunit numeric;
  v_inv record; v_exist numeric; v_costo_prev numeric;
  v_nueva_exist numeric; v_nuevo_costo numeric;
begin
  if p_proveedor_id is null or p_sucursal_id is null then
    raise exception 'Falta proveedor o sucursal';
  end if;
  if p_lineas is null or jsonb_typeof(p_lineas) <> 'array' or jsonb_array_length(p_lineas) = 0 then
    raise exception 'La compra no trae ninguna linea';
  end if;

  -- Validar y sumar ANTES de escribir nada: si una línea viene mal, no se crea
  -- el pedido a medias.
  for v_item in select value from jsonb_array_elements(p_lineas) loop
    v_cant   := coalesce((v_item->>'cantidad')::numeric, 0);
    v_ctotal := coalesce((v_item->>'costo_total')::numeric, 0);
    if (v_item->>'insumo_id') is null then raise exception 'Una linea viene sin insumo'; end if;
    if v_cant <= 0 then raise exception 'Cantidad invalida (%) en una linea', v_cant; end if;
    if v_ctotal < 0 then raise exception 'Costo total negativo (%) en una linea', v_ctotal; end if;
    v_total := v_total + round(v_ctotal, 2);
    v_n := v_n + 1;
  end loop;

  loop
    v_intento := v_intento + 1;
    select 'CD-' || to_char(p_fecha,'YYYYMMDD') || '-' || lpad((count(*)+v_intento)::text,3,'0')
      into v_folio from pedidos
     where numero_pedido like 'CD-' || to_char(p_fecha,'YYYYMMDD') || '-%';
    begin
      insert into pedidos (numero_pedido, fecha, sucursal_id, estatus, total_teorico, total_real)
      values (v_folio, p_fecha, p_sucursal_id, 'cerrado', v_total, v_total)
      returning id into v_pedido_id;
      exit;
    exception when unique_violation then
      if v_intento >= 50 then raise; end if;
    end;
  end loop;

  insert into pedido_proveedor_estatus
    (pedido_id, proveedor_id, estatus, fecha_envio, fecha_completado,
     estatus_entrega, fecha_entrega, recibido_por)
  values (v_pedido_id, p_proveedor_id, 'recibido_completo', now(), now(),
          'entregado', now(), p_registrado_por);

  insert into recepciones
    (pedido_id, proveedor_id, recibido_por, fecha_recepcion, estatus_general, estatus, notas)
  values (v_pedido_id, p_proveedor_id, p_registrado_por, now(), 'completo', 'completo',
          'Compra directa ' || v_folio || coalesce(' - ' || p_nota, ''))
  returning id into v_recepcion;

  for v_item in select value from jsonb_array_elements(p_lineas) loop
    v_cant   := (v_item->>'cantidad')::numeric;
    v_ctotal := round((v_item->>'costo_total')::numeric, 2);

    select i.id, i.nombre, i.unidad_base, i.tipo_control, i.categoria_gasto
      into v_ins from insumos i where i.id = (v_item->>'insumo_id')::uuid;
    if not found then raise exception 'El insumo % no existe', v_item->>'insumo_id'; end if;
    if v_ins.tipo_control = 'preparacion' then
      raise exception 'No se puede comprar %: es una preparacion, se produce en cocina', v_ins.nombre;
    end if;

    -- La cantidad YA viene en unidad base. No hay contenido que aplicar, que
    -- es justo el punto de esta migración.
    v_cunit := round(v_ctotal / v_cant, 6);

    insert into pedido_detalle
      (pedido_id, catalogo_id, insumo_id, proveedor_id, cantidad, cantidad_base,
       costo_referencia, costo_real, capturado_por, fecha_captura)
    values (v_pedido_id, null, v_ins.id, p_proveedor_id, v_cant, v_cant,
            v_cunit, v_cunit, p_registrado_por, now())
    returning id into v_pd_id;

    insert into recepcion_detalle
      (recepcion_id, pedido_detalle_id, cantidad_pedida, cantidad_recibida,
       cantidad_esperada, tiene_discrepancia)
    values (v_recepcion, v_pd_id, v_cant, v_cant, v_cant, false);

    insert into compras_directas
      (folio, pedido_id, sucursal_id, proveedor_id, catalogo_id, insumo_id, cantidad,
       costo_unitario, costo_total, metodo_pago, fecha, nota, registrado_por)
    values (v_folio, v_pedido_id, p_sucursal_id, p_proveedor_id, null, v_ins.id, v_cant,
            v_cunit, v_ctotal, p_metodo_pago, p_fecha, p_nota, p_registrado_por)
    returning id into v_cd_id;

    if v_ins.tipo_control = 'gasto' then
      insert into gastos_operativos
        (categoria, descripcion, monto, metodo_pago, fecha, nota, registrado_por)
      values (coalesce(v_ins.categoria_gasto,'Otros'),
              v_ins.nombre || ' x ' || v_cant || ' ' || coalesce(v_ins.unidad_base,'')
                || ' (compra directa ' || v_folio || ')',
              v_ctotal, p_metodo_pago, p_fecha, p_nota, p_registrado_por);
      v_n_gasto := v_n_gasto + 1;
    else
      select * into v_inv from inventario_sucursal
       where sucursal_id = p_sucursal_id and insumo_id = v_ins.id for update;
      if not found then
        insert into inventario_sucursal (sucursal_id, insumo_id, existencia, costo_promedio, minimo_stock)
        values (p_sucursal_id, v_ins.id, 0, 0, 0) returning * into v_inv;
      end if;
      v_exist := coalesce(v_inv.existencia,0);
      v_costo_prev := coalesce(v_inv.costo_promedio,0);
      v_nueva_exist := round(v_exist + v_cant, 3);
      -- Promedio ponderado, idéntico al de entradaSucursalDB: con existencia
      -- en cero o en negativo no hay promedio que ponderar y manda el nuevo.
      v_nuevo_costo := case when v_exist > 0 and v_costo_prev > 0
        then round(((v_exist*v_costo_prev)+(v_cant*v_cunit))/(v_exist+v_cant), 4)
        else round(v_cunit, 4) end;
      update inventario_sucursal
         set existencia = v_nueva_exist, costo_promedio = v_nuevo_costo, updated_at = now()
       where id = v_inv.id;
      insert into movimientos_sucursal
        (sucursal_id, insumo_id, tipo, cantidad, costo_unitario, fecha,
         recepcion_id, compra_directa_id, nota, registrado_por)
      values (p_sucursal_id, v_ins.id, 'entrada_compra_directa',
              v_cant, v_cunit, p_fecha, v_recepcion, v_cd_id,
              'Compra directa ' || v_folio || ': ' || v_cant || ' '
                || coalesce(v_ins.unidad_base,'') || ' de ' || v_ins.nombre,
              p_registrado_por);
      v_n_inv := v_n_inv + 1;
    end if;
  end loop;

  return jsonb_build_object('folio',v_folio,'pedido_id',v_pedido_id,'recepcion_id',v_recepcion,
                            'total',v_total,'lineas',v_n,'a_inventario',v_n_inv,'a_gasto',v_n_gasto);
end;
$fn$;

grant execute on function fn_registrar_compra_directa(uuid,uuid,text,jsonb,text,text,date)
  to anon, authenticated;
