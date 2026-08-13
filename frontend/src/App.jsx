import React, { useState, useEffect, useRef } from 'react';
import { MapContainer, TileLayer, GeoJSON, useMapEvents, useMap, ZoomControl } from 'react-leaflet';
import './App.css';

// ─── Map zoom listener (invisible helper component) ───────────────────────
function MapZoomListener({ setZoom }) {
  const map = useMapEvents({
    zoomend: () => setZoom(map.getZoom()),
  });
  return null;
}

// ─── Map controller: gives the parent access to the Leaflet map instance ──
function MapController({ mapRef }) {
  const map = useMap();
  useEffect(() => { mapRef.current = map; }, [map, mapRef]);
  return null;
}

// ─── Send icon SVG ────────────────────────────────────────────────────────
const SendIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <line x1="22" y1="2" x2="11" y2="13" />
    <polygon points="22 2 15 22 11 13 2 9 22 2" />
  </svg>
);

// ─── Sidebar Component ────────────────────────────────────────────────────
function Sidebar({ region, onClose }) {
  const [messages, setMessages] = useState([]);
  const [inputText, setInputText] = useState('');
  const [isTyping, setIsTyping] = useState(true);
  const chatEndRef = useRef(null);
  const introControllerRef = useRef(null);
  const askControllerRef = useRef(null);
  const inputRef = useRef(null);

  // Auto-scroll to newest message
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Stream intro whenever region changes
  useEffect(() => {
    if (introControllerRef.current) introControllerRef.current.abort();

    let isMounted = true;
    const controller = new AbortController();
    introControllerRef.current = controller;

    const fetchIntro = async () => {
      try {
        const res = await fetch(`http://localhost:8000/intro/${region}`, {
          signal: controller.signal,
        });
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          if (isMounted) {
            setMessages(prev => {
              const next = [...prev];
              next[next.length - 1].content += chunk;
              return next;
            });
          }
        }
      } catch (err) {
        if (err.name !== 'AbortError') console.error('Intro stream failed:', err);
      } finally {
        if (isMounted) setIsTyping(false);
      }
    };

    setMessages([{ role: 'assistant', content: '' }]);
    setIsTyping(true);
    fetchIntro();

    return () => {
      isMounted = false;
      controller.abort();
      fetch(`http://localhost:8000/clear/${region}`, { method: 'DELETE' }).catch(() => { });
    };
  }, [region]);

  // Send a question
  const handleAsk = async () => {
    if (!inputText.trim() || isTyping) return;
    if (askControllerRef.current) askControllerRef.current.abort();

    const question = inputText.trim();
    setInputText('');
    
    // Create the updated messages array with the new user question
    const updatedMessages = [
      ...messages,
      { role: 'user', content: question },
      { role: 'assistant', content: '' },
    ];
    
    setMessages(updatedMessages);
    setIsTyping(true);

    const controller = new AbortController();
    askControllerRef.current = controller;

    try {
      // Send the context WITHOUT the empty assistant message we just added
      // This way backend gets full conversation including the user's question
      const contextToSend = updatedMessages.slice(0, -1);
      
      const res = await fetch('http://localhost:8000/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ location: region, question, context: contextToSend }),
        signal: controller.signal,
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        setMessages(prev => {
          const next = [...prev];
          next[next.length - 1].content += chunk;
          return next;
        });
      }
    } catch (err) {
      if (err.name !== 'AbortError') console.error('Ask failed:', err);
    } finally {
      setIsTyping(false);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  };

  return (
    <div className="sidebar">
      {/* Header */}
      <div className="sidebar-header">
        <div className="sidebar-header-left">
          <span className="sidebar-label">📍 Region Explorer</span>
          <h2 className="sidebar-region-name">{region}</h2>
        </div>
        <button className="close-btn" onClick={onClose} title="Close">✕</button>
      </div>

      {/* Chat history */}
      <div className="chat-history">
        {messages.map((msg, idx) => (
          <div key={idx} className={`msg-row ${msg.role}`}>
            {msg.role === 'assistant' && (
              <div className="msg-avatar assistant-avatar">🗺️</div>
            )}
            <div className={`msg-bubble ${msg.role}`}>
              {msg.content || (isTyping && idx === messages.length - 1 ? '' : '…')}
            </div>
            {msg.role === 'user' && (
              <div className="msg-avatar user-avatar">👤</div>
            )}
          </div>
        ))}

        {/* Typing indicator — shown while streaming */}
        {isTyping && (
          <div className="typing-indicator">
            <div className="typing-dots">
              <span /><span /><span />
            </div>
            Searching records…
          </div>
        )}
        <div ref={chatEndRef} />
      </div>

      {/* Input bar */}
      <div className="input-bar">
        <input
          ref={inputRef}
          className="chat-input"
          type="text"
          value={inputText}
          onChange={e => setInputText(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && handleAsk()}
          placeholder={`Ask anything about ${region}…`}
          disabled={isTyping}
        />
        <button
          className="send-btn"
          onClick={handleAsk}
          disabled={isTyping || !inputText.trim()}
          title="Send"
        >
          <SendIcon />
        </button>
      </div>
    </div>
  );
}

// ─── App Component ────────────────────────────────────────────────────────
function App() {
  const [statesData, setStatesData] = useState(null);
  const [districtsData, setDistrictsData] = useState(null);
  const [zoomLevel, setZoomLevel] = useState(5);
  const [selectedRegion, setSelectedRegion] = useState(null);
  const selectedLayerRef = useRef(null);  // tracks the highlighted Leaflet layer
  const mapRef = useRef(null);  // Leaflet map instance

  // Extended bounds: covers mainland + Andaman & Nicobar (~93°E) + Lakshadweep (~72°E, 8°N)
  const indiaBounds = [
    [5.5, 66.0],   // South-West — includes Lakshadweep
    [37.0, 120.0],  // North-East — expanded to properly contain Andaman & Nicobar
  ];

  useEffect(() => {
    fetch('/Indian_States.geojson').then(r => r.json()).then(setStatesData);
    fetch('/Indian_Districts.geojson').then(r => r.json()).then(setDistrictsData);
  }, []);

  const getDefaultStyle = () => ({
    fillColor: zoomLevel < 6 ? '#3b82f6' : '#f97316',
    fillOpacity: zoomLevel < 6 ? 0.15 : 0.08,
    color: zoomLevel < 6 ? '#3b82f6' : '#f97316',
    weight: zoomLevel < 6 ? 1.5 : 1,
  });

  const selectedStyle = {
    fillColor: '#1d4ed8',
    fillOpacity: 0.55,
    color: '#63b3ed',
    weight: 2.5,
  };

  const HOVER_TOOLTIP_OPTS = (name) => ({
    sticky: true, direction: 'top', offset: [0, -6], className: 'region-tooltip',
  });

  const LABEL_TOOLTIP_OPTS = {
    permanent: true, direction: 'center', className: 'region-label',
  };

  const onFeatureClick = (feature, layer) => {
    const name = feature.properties.NAME_2 || feature.properties.NAME_1 || 'Unknown Region';
    
    // Determine if this is a state or district based on NAME_2 presence
    const isDistrict = !!feature.properties.NAME_2;
    const targetZoom = isDistrict ? 8 : 6;

    // Store layer metadata for robust style management
    layer._isDistrict = isDistrict;
    layer._layerName = name;

    // Helper to get the appropriate hover style based on layer type
    const getHoverStyle = () => {
      return {
        fillColor: '#1d4ed8',  // Always use dark blue for hover
        fillOpacity: 0.45,     // Hover opacity
        color: '#63b3ed',      // Hover border color
        weight: 2.5,           // Hover border weight
      };
    };

    // Default state: sticky hover tooltip
    layer.bindTooltip(name, HOVER_TOOLTIP_OPTS(name));
    layer.setStyle(getDefaultStyle());

    layer.on({
      click: () => {
        // Reset previously selected layer — restore style + swap back to hover tooltip
        if (selectedLayerRef.current && selectedLayerRef.current !== layer) {
          const prevName = selectedLayerRef.current.getTooltip()?.getContent() || '';
          selectedLayerRef.current.setStyle(getDefaultStyle());
          selectedLayerRef.current.bindTooltip(prevName, HOVER_TOOLTIP_OPTS(prevName));
          
          // Unlock map when deselecting previous region
          if (mapRef.current) {
            mapRef.current.dragging.enable();
            mapRef.current.touchZoom.enable();
            mapRef.current.doubleClickZoom.enable();
            mapRef.current.scrollWheelZoom.enable();
            mapRef.current.boxZoom.enable();
            mapRef.current.keyboard.enable();
          }
        }

        // Apply blue highlight
        layer.setStyle(selectedStyle);
        layer.bringToFront();

        // Swap to permanent center label
        layer.bindTooltip(name, LABEL_TOOLTIP_OPTS);
        layer.openTooltip();

        // Fly the map to show this region (fixes A&N visibility) with appropriate zoom level
        if (mapRef.current) {
          mapRef.current.flyToBounds(layer.getBounds(), {
            padding: [60, 60],
            maxZoom: targetZoom,
            duration: 0.9,
          });
          
          // Lock the map: disable panning and zooming when region is focused
          mapRef.current.dragging.disable();
          mapRef.current.touchZoom.disable();
          mapRef.current.doubleClickZoom.disable();
          mapRef.current.scrollWheelZoom.disable();
          mapRef.current.boxZoom.disable();
          mapRef.current.keyboard.disable();
        }

        selectedLayerRef.current = layer;
        setSelectedRegion(name);
      },
      mouseover: e => {
        if (e.target === selectedLayerRef.current) return;
        // Only apply hover if not already in a selected state
        e.target.setStyle(getHoverStyle());
        e.target.bringToFront();
      },
      mouseout: e => {
        if (e.target === selectedLayerRef.current) return;
        // Robustly restore default style, recalculating it fresh to avoid stale values
        e.target.setStyle(getDefaultStyle());
        e.target.bringToBack();
      },
    });
  };

  const zoomLabel = zoomLevel < 6 ? 'State view' : 'District view';

  return (
    <div className="app-shell">
      {/* ── Map Pane ── */}
      <div className={`map-pane ${selectedRegion ? 'sidebar-open' : ''}`}>
        {/* HUD overlay */}
        <div className="map-hud">
          <div className="hud-title">🇮🇳 <span>India</span> Explorer</div>
          <div className="hud-hint">
            {selectedRegion ? `Exploring · ${selectedRegion}` : 'Click any region to explore'}
          </div>
        </div>

        {/* Zoom badge */}
        <div className="map-zoom-badge">⊕ {zoomLabel} · z{zoomLevel}</div>

        <MapContainer
          center={[20.5937, 78.9629]}
          zoom={5}
          minZoom={4}
          maxBounds={indiaBounds}
          maxBoundsViscosity={1.0}
          zoomControl={false}
          style={{ height: '100%', width: '100%' }}
        >
          <MapController mapRef={mapRef} />
          <MapZoomListener setZoom={setZoomLevel} />
          <ZoomControl position="bottomleft" />

          {/* Dark basemap */}
          <TileLayer
            url="https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
            attribution='&copy; <a href="https://carto.com/">CartoDB</a>'
          />

          {zoomLevel < 7 && statesData && (
            <GeoJSON
              key="states"
              data={statesData}
              onEachFeature={onFeatureClick}
              style={{ color: '#3b82f6', weight: 3, fillOpacity: 0.15 }}
            />
          )}

          {zoomLevel >= 7 && districtsData && (
            <GeoJSON
              key="districts"
              data={districtsData}
              onEachFeature={onFeatureClick}
              style={{ color: '#f97316', weight: 1, fillOpacity: 0.08 }}
            />
          )}

          {zoomLevel >= 7 && statesData && (
            <GeoJSON
              key="states-overlay"
              data={statesData}
              style={{ color: '#3b82f6', weight: 2.5, fillOpacity: 0, fill: false }}
              interactive={false}
            />
          )}
        </MapContainer>
      </div>

      {/* ── Sidebar Pane ── */}
      <div className={`sidebar-pane ${selectedRegion ? 'open' : ''}`}>
        {selectedRegion && (
          <Sidebar
            region={selectedRegion}
            onClose={() => {
              if (selectedLayerRef.current) {
                const prevName = selectedLayerRef.current.getTooltip()?.getContent() || '';
                selectedLayerRef.current.setStyle(getDefaultStyle());
                // Restore hover tooltip
                selectedLayerRef.current.bindTooltip(prevName, {
                  sticky: true, direction: 'top', offset: [0, -6], className: 'region-tooltip',
                });
                selectedLayerRef.current = null;
              }
              
              // Unlock the map when closing sidebar
              if (mapRef.current) {
                mapRef.current.dragging.enable();
                mapRef.current.touchZoom.enable();
                mapRef.current.doubleClickZoom.enable();
                mapRef.current.scrollWheelZoom.enable();
                mapRef.current.boxZoom.enable();
                mapRef.current.keyboard.enable();
              }
              
              setSelectedRegion(null);
            }}
          />
        )}
      </div>
    </div>
  );
}

export default App;