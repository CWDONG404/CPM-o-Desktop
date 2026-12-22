import React from 'react';
import type { MapCard, MapCoordinate, MapMarker, MapRoute } from '@cpmo/protocol';
import { useConfig } from '../../hooks/useConfig';
import { ACCENT, BORDER_SUBTLE, SURFACE_SUBTLE, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';

const LEAFLET_CSS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
const LEAFLET_JS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
const MAX_MARKERS = 20;
const MAX_ROUTES = 3;
const MAX_PATH_POINTS = 300;

interface AMapDisplayConfig {
  apiKey: string;
  securityCode?: string;
  serviceHost?: string;
}

function configValue(fields: Array<{ key: string; value: unknown }> | undefined, key: string): string {
  const value = fields?.find((field) => field.key === key)?.value;
  return typeof value === 'string' ? value.trim() : '';
}

function useAMapDisplayConfig(): AMapDisplayConfig | null {
  const { data } = useConfig('interaction');
  const apiKey = configValue(data?.fields, 'amapJsApiKey');
  const securityCode = configValue(data?.fields, 'amapJsSecurityCode');
  const serviceHost = configValue(data?.fields, 'amapJsServiceHost');
  if (apiKey === '' || (securityCode === '' && serviceHost === '')) return null;
  return {
    apiKey,
    ...(securityCode !== '' ? { securityCode } : {}),
    ...(serviceHost !== '' ? { serviceHost } : {}),
  };
}

function validCoordinate(point: MapCoordinate): boolean {
  return (
    Number.isFinite(point.latitude) &&
    point.latitude >= -90 &&
    point.latitude <= 90 &&
    Number.isFinite(point.longitude) &&
    point.longitude >= -180 &&
    point.longitude <= 180
  );
}

function cleanCard(card: MapCard): { markers: MapMarker[]; routes: MapRoute[] } {
  const markers = card.markers.filter(validCoordinate).slice(0, MAX_MARKERS);
  const routes = (card.routes ?? [])
    .map((route) => ({ ...route, path: route.path.filter(validCoordinate).slice(0, MAX_PATH_POINTS) }))
    .filter((route) => route.path.length > 0)
    .slice(0, MAX_ROUTES);
  return { markers, routes };
}

function serializedMapData(data: { markers: MapMarker[]; routes: MapRoute[] }): string {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function leafletMapDocument(data: { markers: MapMarker[]; routes: MapRoute[] }): string {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${LEAFLET_CSS}"><style>
html,body,#map{width:100%;height:100%;margin:0;background:#e8ece9}.leaflet-control-attribution{font:9px sans-serif!important}
.pin{width:25px;height:25px;border-radius:13px 13px 13px 3px;background:${ACCENT};color:#fff;transform:rotate(-45deg);display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:0 2px 5px #0005}.pin span{transform:rotate(45deg);font:700 11px sans-serif}</style></head><body><div id="map"></div>
<script src="${LEAFLET_JS}"></script><script>
const data=${serializedMapData(data)};
const all=[...data.markers,...data.routes.flatMap(r=>r.path)];
const fallback=all[0]||{latitude:39.9042,longitude:116.4074};
const map=L.map('map',{zoomControl:true,attributionControl:true}).setView([fallback.latitude,fallback.longitude],13);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'&copy; OpenStreetMap contributors'}).addTo(map);
data.routes.forEach((route,i)=>L.polyline(route.path.map(p=>[p.latitude,p.longitude]),{color:i===0?'${ACCENT}':'#667085',weight:i===0?6:4,opacity:i===0?.9:.55}).addTo(map));
data.markers.forEach((m,i)=>{const icon=L.divIcon({className:'',html:'<div class="pin"><span>'+(i+1)+'</span></div>',iconSize:[29,29],iconAnchor:[8,27]});const marker=L.marker([m.latitude,m.longitude],{icon}).addTo(map);marker.bindPopup('<b>'+escapeHtml(m.name||'地点')+'</b>'+(m.address?'<br>'+escapeHtml(m.address):''));});
if(all.length>1){map.fitBounds(L.latLngBounds(all.map(p=>[p.latitude,p.longitude])),{padding:[24,24],maxZoom:16});}
function escapeHtml(v){return String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
</script></body></html>`;
}

export function amapMapDocument(
  data: { markers: MapMarker[]; routes: MapRoute[] },
  config: AMapDisplayConfig,
): string {
  const security = config.serviceHost
    ? { serviceHost: config.serviceHost }
    : config.securityCode
      ? { securityJsCode: config.securityCode }
      : {};
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body,#map{width:100%;height:100%;margin:0;background:#e8ece9}.pin{width:25px;height:25px;border-radius:13px 13px 13px 3px;background:${ACCENT};color:#fff;transform:rotate(-45deg);display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:0 2px 5px #0005}.pin span{transform:rotate(45deg);font:700 11px sans-serif}</style>
<script>window._AMapSecurityConfig=${JSON.stringify(security).replace(/</g, '\\u003c')};</script>
<script src="https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(config.apiKey)}"></script></head><body><div id="map"></div><script>
const data=${serializedMapData(data)};
function outOfChina(lat,lng){return lng<72.004||lng>137.8347||lat<0.8293||lat>55.8271}
function delta(lat,lng){const x=lng-105,y=lat-35,pi=Math.PI;let dLat=-100+2*x+3*y+.2*y*y+.1*x*y+.2*Math.sqrt(Math.abs(x));dLat+=(20*Math.sin(6*x*pi)+20*Math.sin(2*x*pi))*2/3;dLat+=(20*Math.sin(y*pi)+40*Math.sin(y*pi/3))*2/3;dLat+=(160*Math.sin(y*pi/12)+320*Math.sin(y*pi/30))*2/3;let dLng=300+x+2*y+.1*x*x+.1*x*y+.1*Math.sqrt(Math.abs(x));dLng+=(20*Math.sin(6*x*pi)+20*Math.sin(2*x*pi))*2/3;dLng+=(20*Math.sin(x*pi)+40*Math.sin(x*pi/3))*2/3;dLng+=(150*Math.sin(x*pi/12)+300*Math.sin(x*pi/30))*2/3;const rad=lat/180*pi,magic=Math.sin(rad),ee=.00669342162296594323,a=6378245,m=1-ee*magic*magic;return[dLat*180/((a*(1-ee))/(m*Math.sqrt(m))*pi),dLng*180/(a/Math.sqrt(m)*Math.cos(rad)*pi)]}
function gcj(p){if(outOfChina(p.latitude,p.longitude))return[p.longitude,p.latitude];const d=delta(p.latitude,p.longitude);return[p.longitude+d[1],p.latitude+d[0]]}
const all=[...data.markers,...data.routes.flatMap(r=>r.path)],fallback=all[0]||{latitude:39.9042,longitude:116.4074};
const map=new AMap.Map('map',{center:gcj(fallback),zoom:13});const overlays=[];
data.routes.forEach((route,i)=>{const line=new AMap.Polyline({path:route.path.map(gcj),strokeColor:i===0?'${ACCENT}':'#667085',strokeWeight:i===0?6:4,strokeOpacity:i===0?.9:.55,lineJoin:'round',lineCap:'round'});map.add(line);overlays.push(line)});
data.markers.forEach((m,i)=>{const marker=new AMap.Marker({position:gcj(m),content:'<div class="pin"><span>'+(i+1)+'</span></div>',offset:new AMap.Pixel(-8,-27),title:m.name||'地点'});map.add(marker);overlays.push(marker);if(m.name||m.address){const info=new AMap.InfoWindow({content:'<b>'+escapeHtml(m.name||'地点')+'</b>'+(m.address?'<br>'+escapeHtml(m.address):''),offset:new AMap.Pixel(6,-28)});marker.on('click',()=>info.open(map,marker.getPosition()))}});
if(overlays.length>1)map.setFitView(overlays,false,[24,24,24,24],16);
function escapeHtml(v){return String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
</script></body></html>`;
}

function formatDistance(meters: number | null): string | null {
  if (meters === null) return null;
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
}

function formatDuration(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return minutes >= 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分` : `${minutes} 分钟`;
}

const ROUTE_LABELS: Record<MapRoute['mode'], string> = {
  driving: '驾车',
  walking: '步行',
  transit: '公交',
  cycling: '骑行',
};

export function MapCardView({ card }: { card: MapCard }): React.ReactElement {
  const amapConfig = useAMapDisplayConfig();
  const data = React.useMemo(() => cleanCard(card), [card]);
  const useAMap = card.provider === 'amap' && amapConfig !== null;
  const document = React.useMemo(
    () => (useAMap && amapConfig !== null ? amapMapDocument(data, amapConfig) : leafletMapDocument(data)),
    [amapConfig, data, useAMap],
  );

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ color: TEXT_SECONDARY, fontSize: 10 }}>地图</div>
          <div style={{ color: TEXT_PRIMARY, fontSize: 13, fontWeight: 600 }}>{card.title}</div>
        </div>
        <div
          style={{
            color: TEXT_SECONDARY,
            fontSize: 10,
            flex: 'none',
            maxWidth: '48%',
            overflowWrap: 'anywhere',
            textAlign: 'right',
          }}
        >
          {useAMap ? '高德地图' : card.provider === 'amap' ? '高德数据 · OSM 底图' : 'OpenStreetMap'}
        </div>
      </div>
      <iframe
        title={card.title}
        srcDoc={document}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        loading="lazy"
        style={{
          width: '100%',
          height: 250,
          boxSizing: 'border-box',
          border: `1px solid ${BORDER_SUBTLE}`,
          borderRadius: 6,
          display: 'block',
        }}
      />
      {data.routes.length > 0 ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
          {data.routes.map((route, index) => (
            <span key={`${route.mode}-${index}`} style={{ padding: '3px 7px', background: SURFACE_SUBTLE, fontSize: 10 }}>
              {ROUTE_LABELS[route.mode]} · {formatDistance(route.distanceMeters)} · {formatDuration(route.durationSeconds)}
            </span>
          ))}
        </div>
      ) : null}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
        {data.markers.slice(0, 8).map((marker, index) => (
          <div key={marker.id} style={{ display: 'grid', gridTemplateColumns: '20px minmax(0, 1fr) auto', gap: 7, alignItems: 'center' }}>
            <span style={{ color: ACCENT, fontSize: 11, fontWeight: 600 }}>{index + 1}</span>
            <span style={{ minWidth: 0 }}>
              <span style={{ display: 'block', color: TEXT_PRIMARY, fontSize: 11 }}>{marker.name}</span>
              {marker.address !== null ? (
                <span style={{ display: 'block', color: TEXT_SECONDARY, fontSize: 10 }}>{marker.address}</span>
              ) : null}
            </span>
            {formatDistance(marker.distanceMeters) !== null ? (
              <span style={{ color: TEXT_SECONDARY, fontSize: 10 }}>{formatDistance(marker.distanceMeters)}</span>
            ) : null}
          </div>
        ))}
      </div>
      {card.note !== null ? <div style={{ color: TEXT_SECONDARY, fontSize: 10, marginTop: 8 }}>{card.note}</div> : null}
    </div>
  );
}
