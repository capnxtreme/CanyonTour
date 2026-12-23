# Canyon Tour App Requirements

## Overview
A web application that helps users plan and share scenic canyon drives with friends through QR codes that link to Google Maps navigation with waypoints.

## Core Features
1. Route Planning
   - Select start and end points
   - Add waypoints along the route
   - Preview route on map
   - Save favorite routes

2. Route Sharing
   - Generate QR code for saved routes
   - QR code links to Google Maps with all waypoints
   - Share routes via QR code or direct link

3. User Experience
   - Simple, intuitive interface
   - Mobile-responsive design
   - Quick route creation process

## Technical Requirements

### Frontend
- React.js for UI components
- Map integration (Google Maps API)
- QR code generation library
- Responsive design for mobile use

### Backend
- Node.js/Express server
- MongoDB for storing routes
- RESTful API endpoints

### APIs
- Google Maps API for:
  - Route visualization
  - Navigation links
  - Geocoding
- QR code generation

## User Flow
1. User enters start location
2. User adds waypoints along canyon route
3. User previews route on map
4. User saves route
5. System generates QR code
6. Friends scan QR code to open route in Google Maps

## Future Enhancements
- User accounts for saving favorite routes
- Route ratings and reviews
- Estimated drive time calculations
- Points of interest along routes
- Weather integration
- Traffic conditions

## Technical Stack
- Frontend: React 19 + TypeScript + Vite (app in `canyon-tour/`)
- Maps: Google Maps API (optional; keyless mode supported)
- QR Code: qrcode.react
- Styling: Tailwind CSS
- Testing: Vitest + Testing Library
- Lint: ESLint (flat config)
- CI: GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, `lint`, `test`, and `build` on pushes/PRs to `main` (Node 22)

## Development Phases
1. Basic route planning and map integration
2. QR code generation and sharing
3. Route storage and management
4. User accounts and favorites
5. Additional features and polish 