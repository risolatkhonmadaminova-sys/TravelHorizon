# TravelHorizon

TravelHorizon is a travel website for discovering tours, exploring destinations, and contacting the team about travel experiences. It includes a public-facing website, an admin panel, customer authentication, and a backend API connected to PostgreSQL.

## Features

### Public website
- Browse available tours and travel experiences.
- Explore information about the company and its services.
- View destination and tour images.
- Contact the team through the website.

### Customer accounts
- Customer registration and login.
- Secure password hashing using Node.js `scrypt`.
- Session-based authentication using HTTP-only cookies.
- Customer account page with profile information.
- Logout functionality.
- CSRF protection and same-origin request validation.
- Rate limiting for authentication endpoints.

### Admin panel
- Admin login.
- Manage website content and tour information.
- Work with customer enquiries.
- Protected admin functionality.

### Backend
- Node.js and Express.
- PostgreSQL database.
- Database migrations.
- REST API endpoints.
- Telegram enquiry integration.
- Environment-based configuration.

## Technology Stack

| Area | Technology |
|---|---|
| Frontend | HTML, CSS, JavaScript |
| Backend | Node.js, Express |
| Database | PostgreSQL |
| Database driver | `pg` |
| Authentication | Session-based authentication, `scrypt` |
| Security | CSRF protection, HTTP-only cookies, rate limiting |
| Deployment | Render |
| Version control | Git and GitHub |

## Project Structure

```text
TravelHorizon/
├── public/
│   ├── index.html
│   ├── tours.html
│   ├── about.html
│   ├── partners.html
│   ├── experiences.html
│   ├── contacts.html
│   ├── admin-login.html
│   ├── admin.html
│   ├── account.html
│   ├── css/
│   ├── js/
│   └── images/
├── scripts/
│   └── migrate-json-to-postgres.js
├── test/
├── database.js
├── server.js
├── package.json
├── package-lock.json
├── docker-compose.yml
├── .env.example
├── .gitignore
└── README.md
```

*The structure above is a simplified overview; individual files and folders may vary as the project develops.*

## Requirements

Before running the project locally, make sure you have installed:

- Node.js
- npm
- PostgreSQL
- Docker Desktop (if using the provided Docker Compose configuration)
- Git

## Local Setup

### 1. Clone the repository

```bash
git clone https://github.com/risolatkhonmadaminova-sys/TravelHorizon.git
cd TravelHorizon
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Create a `.env` file in the project root using `.env.example` as a reference.

Configure the required values, including:

```env
PORT=3000
DATABASE_URL=your_postgresql_connection_string
NODE_ENV=development
```

Add the other environment variables required by your local configuration, such as admin credentials and Telegram settings.

**Important:** Never commit `.env` or expose database passwords, API keys, session secrets, or other credentials.

### 4. Start PostgreSQL

You can use a local PostgreSQL installation or the project's Docker Compose configuration.

If using Docker Compose:

```bash
docker compose up -d
```

Make sure the database connection details in your environment configuration match the database you are running.

### 5. Run the application

```bash
npm start
```

The standard local address is:

[http://localhost:3000](http://localhost:3000)

The application uses the `PORT` environment variable. If it is not specified, the default port is `3000`.

For a separate local test-server run, you can use another port:

```bash
PORT=3001 node server.js
```

Then open:

[http://localhost:3001](http://localhost:3001)

If the server listens on `0.0.0.0`, use `localhost` in your browser when accessing it from the same computer. `0.0.0.0` is the server's bind address, not the usual browser address.

## Database

TravelHorizon uses PostgreSQL to store application data.

The database includes information related to:

- Tours and website content.
- Customer accounts.
- Customer sessions.
- Enquiries and other application data.

Database initialization and schema updates are handled through migration scripts.

### Run database migrations

```bash
npm run db:migrate
```

The standard application startup command also runs the configured pre-start migration script.

### Database safety

- Keep database credentials in environment variables.
- Do not commit `.env` files.
- Use a separate test database for automated tests.
- Never run automated tests against the production database.
- Back up important production data before performing database maintenance.

## Customer Authentication

The customer authentication system supports registration, login, account access, and logout.

### Authentication endpoints

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/customer/csrf` | Obtain a CSRF token |
| POST | `/api/customer/register` | Register a customer |
| POST | `/api/customer/login` | Log in |
| GET | `/api/customer/me` | Get the current customer |
| POST | `/api/customer/logout` | Log out |

### Security implementation

- Passwords are hashed using `scrypt` with a random salt.
- Session tokens are generated using cryptographically secure random bytes.
- Only SHA-256 hashes of session tokens are stored in the database.
- Session cookies are HTTP-only.
- CSRF protection is applied to relevant customer requests.
- Same-origin validation helps protect authentication requests.
- Authentication endpoints use rate limiting.
- Sessions have a 30-day expiration period.
- Cookies use `Secure` in production and `SameSite=Strict`.

The frontend does not store customer passwords or session tokens in `localStorage`.

## Admin Panel

The project includes a protected admin area for managing website content.

The admin interface is available locally at:

[http://localhost:3000/admin.html](http://localhost:3000/admin.html)

The admin login page is available at:

[http://localhost:3000/admin-login.html](http://localhost:3000/admin-login.html)

Use the configured admin credentials from your environment variables.

## API Documentation

The backend provides API documentation through Swagger UI.

When the local server is running, open:

[http://localhost:3000/api-docs](http://localhost:3000/api-docs)

If you start the application on another port, replace `3000` with that port.

## Testing

The project includes automated tests for backend functionality, database operations, and authentication.

Install dependencies first:

```bash
npm install
```

Run the test suite:

```bash
npm test
```

### Testing database

Automated database tests must use a separate test database.

Configure `TEST_DATABASE_URL` for the test environment and make sure the test database is running before executing database tests.

**Never point `TEST_DATABASE_URL` to the production database.**

## Deployment

The application is deployed using Render.

### Deployment overview

1. Push the latest project changes to GitHub.
2. Connect the GitHub repository to Render.
3. Configure the build and start commands.
4. Add the required environment variables.
5. Configure the production PostgreSQL connection.
6. Deploy the application.
7. Verify the public website and backend endpoints.

### Environment variables

Configure the required production environment variables in the Render dashboard.

These may include:

- `NODE_ENV`
- `DATABASE_URL`
- Admin credentials and authentication secrets.
- Telegram bot configuration.
- Any other variables required by the application.

Do not put secrets directly into source code or commit them to GitHub.

### Port configuration

Render provides the application port through the `PORT` environment variable. The application should use this value rather than relying on a hardcoded production port.

### Production verification

After deployment, verify:

- The public website loads.
- Customer registration works.
- Customer login works.
- The account page displays the correct customer information.
- Logout works.
- Admin authentication works.
- Database-backed functionality works.
- Contact and enquiry functionality works.

## Version Control

The project is maintained using Git and GitHub.

To upload changes:

```bash
git add .
git commit -m "Describe your changes"
git push origin main
```

Make sure sensitive files and local configuration are excluded through `.gitignore`.

## Future Improvements

Potential future improvements include:

- Expanding tour management functionality.
- Improving the admin dashboard.
- Adding customer booking functionality.
- Improving analytics and reporting.
- Adding further automated tests.
- Enhancing the responsive design and accessibility.

## Author

Developed as an academic software development project.
