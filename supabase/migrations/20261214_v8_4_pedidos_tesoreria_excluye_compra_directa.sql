-- v8.4 — v_pedidos_tesoreria deja de contar las compras directas.
--
-- EL BUG
--
-- Desde la v8.2 la compra directa genera su propio pedido, nacido cerrado,
-- para poder crear su recepción: recepciones.pedido_id es NOT NULL y una
-- recepción no puede existir sin pedido.
--
-- El efecto colateral no estaba a la vista: ese pedido también crea un renglón
-- en pedido_proveedor_estatus, que es justo de donde cuelga
-- v_pedidos_tesoreria. Así que la misma compra salía en las DOS vistas que
-- lee tesorería — v_pedidos_tesoreria y v_compras_directas_tesoreria — y la
-- habrían contado dos veces.
--
-- Medido con una compra de prueba de $180 antes del arreglo:
--   v_pedidos_tesoreria .......... 1 fila por $180.00
--   v_compras_directas_tesoreria .. 1 fila por $180.00
--
-- Se excluyen por existencia en compras_directas, no por el prefijo CD- del
-- folio: la liga es el hecho, el prefijo es nada más cómo se ve. Verificado
-- que no se cae ningún pedido legítimo: 366 filas antes y después.

create or replace view v_pedidos_tesoreria as
 WITH linea AS (
         SELECT ppe_1.id AS ppe_id,
            pd.id AS pd_id,
            pd.cantidad,
            COALESCE(pd.costo_real, pd.costo_referencia) AS cu
           FROM pedido_proveedor_estatus ppe_1
             JOIN pedido_detalle pd ON pd.pedido_id = ppe_1.pedido_id AND pd.proveedor_id = ppe_1.proveedor_id
        ), recibido AS (
         SELECT recepcion_detalle.pedido_detalle_id,
            sum(recepcion_detalle.cantidad_recibida) AS q
           FROM recepcion_detalle
          GROUP BY recepcion_detalle.pedido_detalle_id
        )
 SELECT ppe.id::text AS pedido_id,
    p.numero_pedido AS pedido_folio,
    p.fecha AS fecha_pedido,
    tp.id AS proveedor_id,
    tp.rfc AS proveedor_rfc,
    tp.nombre AS proveedor_nombre,
    tp.alias_cocina AS proveedor_alias,
    'ROMA'::text AS centro,
    round(sum(l.cantidad * l.cu), 2) AS importe_pedido,
    round(sum(COALESCE(r.q, 0::numeric) * l.cu), 2) AS importe_recibido,
    tf.nombre AS tipo_flujo,
        CASE tf.nombre
            WHEN 'Compra manual'::text THEN 'cfdi.total'::text
            WHEN 'Commodity'::text THEN 'cfdi.subtotal - coalesce(cfdi.descuento,0)'::text
            ELSE 'revisar'::text
        END AS cotejar_contra,
    ppe.estatus,
    ppe.estatus::text = ANY (ARRAY['recibido_completo'::character varying, 'completo'::character varying, 'recibido_con_faltantes'::character varying]::text[]) AS recibido,
    ( SELECT max(x.fecha_recepcion)::date AS max
           FROM recepciones x
          WHERE x.pedido_id = ppe.pedido_id AND x.proveedor_id = ppe.proveedor_id) AS fecha_recepcion,
    COALESCE(tp.es_interno, false) AS es_traspaso_interno
   FROM pedido_proveedor_estatus ppe
     JOIN pedidos p ON p.id = ppe.pedido_id
     JOIN tes_proveedores tp ON tp.id = ppe.proveedor_id
     LEFT JOIN tipos_flujo_costo tf ON tf.id = tp.tipo_flujo_id
     JOIN linea l ON l.ppe_id = ppe.id
     LEFT JOIN recibido r ON r.pedido_detalle_id = l.pd_id
  WHERE NOT EXISTS (SELECT 1 FROM compras_directas cd WHERE cd.pedido_id = ppe.pedido_id)
  GROUP BY ppe.id, p.numero_pedido, p.fecha, tp.id, tp.rfc, tp.nombre, tp.alias_cocina, ppe.estatus, ppe.pedido_id, ppe.proveedor_id, tp.es_interno, tf.nombre;

comment on view v_pedidos_tesoreria is
 'Pedidos a proveedor por (pedido x proveedor). EXCLUYE las compras directas: esas se reportan en v_compras_directas_tesoreria, y contarlas aqui tambien seria doble conteo.';

grant select on v_pedidos_tesoreria to anon, authenticated;
